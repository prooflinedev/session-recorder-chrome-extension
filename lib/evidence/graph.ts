import { isDictatedSpeech } from '@/lib/session/events';
import type { SessionEvent } from '@/lib/session/types';

export const compareIds = (a: string, b: string) => a < b ? -1 : Number(a > b);
export const compareEvents = (a: SessionEvent, b: SessionEvent) => a.t - b.t || compareIds(a.id, b.id);

export interface EvidenceEdge {
  sourceId: string;
  targetId: string;
  relation: 'linked request' | 'redirect hop' | 'near reporter signal' | 'following interaction' | 'same endpoint' | 'repeated diagnostic' | 'same navigation';
  provenance: 'recorded' | 'inferred';
  weight: number;
}

export interface EvidenceNode {
  event: SessionEvent;
  scope?: string;
  diagnostic?: string;
  intent?: string;
}

export function excerptPrefix(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= 0) return '';
  let end = limit - 1;
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return text.slice(0, end) + '…';
}

function endpoint(value: string): string {
  try {
    const url = new URL(value);
    return url.origin + url.pathname;
  } catch {
    return '[invalid URL]';
  }
}

function requestMessage(event: Extract<SessionEvent, { type: 'net-request' }>): string | undefined {
  const { method, url, status, failed } = event.payload;
  if (typeof method !== 'string' || typeof url !== 'string') return;
  if (failed !== true && !(typeof status === 'number' && status >= 400)) return;
  return `${method} ${endpoint(url)}: ${typeof status === 'number' ? status : 'failed'}`;
}

export function diagnosticMessage(event: SessionEvent): string | undefined {
  let text: unknown;
  if (event.type === 'error') text = event.payload.message;
  if (event.type === 'console' && ['error', 'warn', 'warning'].includes(event.payload.level)) text = event.payload.text;
  if (event.type === 'net-request') text = requestMessage(event);
  if (typeof text !== 'string') return;
  // Normalize CSP hashes before grouping. Console and exception text retain
  // the capture layer's redaction markers. Bodies and stacks stay outside the graph text.
  return excerptPrefix(text, 4096)
    .replace(/sha(?:256|384|512)-[A-Za-z0-9+/=_-]+/g, '[script hash]')
    .replace(/\s+/g, ' ').trim() || undefined;
}

function reporterText(event: SessionEvent): string | undefined {
  switch (event.type) {
    case 'annotation': return Array.isArray(event.payload.shapes) ? event.payload.shapes.slice(0, 16)
      .filter((shape) => shape?.tool === 'text' && typeof shape.text === 'string')
      .map((shape) => excerptPrefix(shape.text!, 4096)).join(' ').slice(0, 4096) : undefined;
    case 'note': return typeof event.payload.text === 'string' ? event.payload.text : '';
    case 'marker': return typeof event.payload.name === 'string' ? event.payload.name : '';
    case 'voice-segment': return !isDictatedSpeech(event) && typeof event.payload.transcript === 'string' ? event.payload.transcript : undefined;
  }
}

interface Scope {
  key: string;
  navigation?: EvidenceNode;
  interaction?: EvidenceNode;
  intent?: EvidenceNode;
  recentDiagnostics: EvidenceNode[];
  patterns: Map<string, EvidenceNode>;
}

export interface EvidenceGraph {
  nodes: Map<string, EvidenceNode>;
  incoming: Map<string, EvidenceEdge[]>;
  outgoing: Map<string, EvidenceEdge[]>;
}

const WINDOW_MS = 5_000;
const MAX_RECENT_DIAGNOSTICS = 6;

export function buildEvidenceGraph(events: readonly SessionEvent[], sessionId: string): EvidenceGraph {
  const graph: EvidenceGraph = { nodes: new Map(), incoming: new Map(), outgoing: new Map() };
  const { nodes, incoming, outgoing } = graph;
  const scopes = new Map<number, Scope>();
  const requests = new Map<string, EvidenceNode[]>();
  const linkedErrors: EvidenceNode[] = [];

  function connect(source: EvidenceNode, target: EvidenceNode, relation: EvidenceEdge['relation'], provenance: EvidenceEdge['provenance'], weight: number) {
    const sourceId = source.event.id;
    const targetId = target.event.id;
    if (sourceId === targetId) return;
    const edge = { sourceId, targetId, relation, provenance, weight };
    const edgesOut = outgoing.get(sourceId);
    const edgesIn = incoming.get(targetId);
    // Construction emits each typed pair once. Shared edge objects are indexed
    // in both directions, so traversal needs no reverse scans.
    if (edgesOut) edgesOut.push(edge);
    else outgoing.set(sourceId, [edge]);
    if (edgesIn) edgesIn.push(edge);
    else incoming.set(targetId, [edge]);
  }

  for (const event of events.filter((e) => e.sessionId === sessionId && typeof e.id === 'string' && Number.isFinite(e.t) && e.payload).sort(compareEvents)) {
    if (nodes.has(event.id)) continue;
    let scope = event.tabId === undefined ? undefined : scopes.get(event.tabId);
    if (event.tabId !== undefined && (!scope || ['nav', 'spa-route', 'tab-opened', 'tab-closed'].includes(event.type))) {
      scope = { key: event.id, recentDiagnostics: [], patterns: new Map() };
      scopes.set(event.tabId, scope);
    }
    const diagnostic = diagnosticMessage(event);
    const node: EvidenceNode = { event, scope: scope?.key, diagnostic, intent: reporterText(event) };
    nodes.set(event.id, node);
    if (event.type === 'net-request' && event.tabId !== undefined && typeof event.payload.requestId === 'string' && event.payload.requestId) {
      const key = JSON.stringify([event.tabId, event.payload.requestId]);
      const hops = requests.get(key);
      const previous = hops?.at(-1);
      if (previous?.event.type === 'net-request' && previous.event.t < event.t &&
          previous.event.payload.status !== undefined &&
          [301, 302, 303, 307, 308].includes(previous.event.payload.status)) {
        connect(previous, node, 'redirect hop', 'recorded', 1);
      }
      if (hops) hops.push(node);
      else requests.set(key, [node]);
    }
    if (event.type === 'error' && typeof event.payload.linkedRequestId === 'string' && event.payload.linkedRequestId) linkedErrors.push(node);
    if (!scope) continue;
    if (event.type === 'nav' || event.type === 'spa-route') scope.navigation = node;
    if (event.type === 'click' || event.type === 'input' || event.type === 'key') scope.interaction = node;
    if (node.intent !== undefined) {
      for (const prior of scope.recentDiagnostics) {
        if (event.t - prior.event.t <= WINDOW_MS) connect(node, prior, 'near reporter signal', 'inferred', 0.55);
      }
      scope.intent = node;
    }
    if (!diagnostic) continue;
    if (scope.intent && event.t - scope.intent.event.t <= WINDOW_MS) connect(scope.intent, node, 'near reporter signal', 'inferred', 0.55);
    if (scope.interaction && event.t - scope.interaction.event.t <= WINDOW_MS) connect(scope.interaction, node, 'following interaction', 'inferred', 0.35);
    if (scope.navigation) connect(scope.navigation, node, 'same navigation', 'inferred', 0.15);
    const key = event.type === 'net-request' ? `endpoint:${event.payload.method} ${endpoint(event.payload.url)}` : diagnostic;
    const prior = scope.patterns.get(key);
    if (prior) connect(prior, node, event.type === 'net-request' ? 'same endpoint' : 'repeated diagnostic', 'inferred', 0.45);
    scope.patterns.set(key, node);
    scope.recentDiagnostics.push(node);
    if (scope.recentDiagnostics.length > MAX_RECENT_DIAGNOSTICS) scope.recentDiagnostics.shift();
  }

  for (const error of linkedErrors) {
    const event = error.event;
    if (event.type !== 'error' || event.tabId === undefined) continue;
    const hops = requests.get(JSON.stringify([event.tabId, event.payload.linkedRequestId]));
    if (!hops) continue;
    // Choose the latest completed hop at the error time. If none has
    // completed yet, the first completion can be reported after the error.
    let low = 0;
    let high = hops.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (hops[middle]!.event.t <= event.t) low = middle + 1;
      else high = middle;
    }
    const target = hops[Math.max(0, low - 1)]!;
    // Identical hop timestamps give no basis for resolving the error link.
    const index = Math.max(0, low - 1);
    if (hops[index - 1]?.event.t === target.event.t || hops[index + 1]?.event.t === target.event.t) continue;
    connect(error, target, 'linked request', 'recorded', 1);
  }

  for (const lists of [incoming, outgoing]) {
    for (const edges of lists.values()) {
      edges.sort((a, b) => b.weight - a.weight || compareIds(a.sourceId, b.sourceId) || compareIds(a.targetId, b.targetId));
    }
  }
  return graph;
}
