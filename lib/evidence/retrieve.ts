import { isProtected } from '@/lib/session/events';
import { BM25, tokenize } from './bm25';
import { buildEvidenceGraph, compareEvents, type EvidenceEdge, type EvidenceGraph, type EvidenceNode } from './graph';
import type { SessionEvent } from '@/lib/session/types';

export interface EvidencePath {
  anchorId: string;
  edges: EvidenceEdge[];
  strength: number;
}

export function traverseEvidence(
  graph: EvidenceGraph,
  anchors: readonly string[],
  { maxDepth = 3, maxVisited = 64 } = {},
): Map<string, EvidencePath> {
  const paths = new Map<string, EvidencePath>();
  const states = new Map<string, EvidencePath[]>();
  const pending: { id: string; path: EvidencePath }[] = [];

  function enqueue(id: string, path: EvidencePath) {
    const previous = states.get(id) ?? [];
    const dominates = (a: EvidencePath, b: EvidencePath) =>
      a.edges.length <= b.edges.length && a.strength >= b.strength;
    // A stronger path can reach a junction with fewer hops left.
    if (previous.some((candidate) => dominates(candidate, path))) return;
    states.set(id, [...previous.filter((candidate) => !dominates(path, candidate)), path]);
    pending.push({ id, path });
  }

  for (const id of anchors) {
    if (pending.length >= maxVisited) break;
    if (graph.nodes.has(id)) enqueue(id, { anchorId: id, edges: [], strength: 1 });
  }
  let visits = 0;
  while (pending.length && visits < maxVisited) {
    pending.sort((a, b) => a.path.strength - b.path.strength ||
      b.path.edges.length - a.path.edges.length ||
      compareEvents(graph.nodes.get(b.id)!.event, graph.nodes.get(a.id)!.event));
    const { id, path } = pending.pop()!;
    if (!states.get(id)?.includes(path)) continue;
    visits++;
    if (path.edges.length && !paths.has(id)) paths.set(id, path);
    if (path.edges.length >= maxDepth) continue;
    for (const edges of [graph.incoming.get(id), graph.outgoing.get(id)]) {
      for (const edge of edges?.slice(0, 8) ?? []) {
        // Scope edges would turn the whole page into a traversal hub.
        if (edge.relation === 'same navigation') continue;
        const related = edge.sourceId === id ? edge.targetId : edge.sourceId;
        const strength = path.strength * edge.weight * (path.edges.length ? 0.8 : 1);
        enqueue(related, { anchorId: path.anchorId, edges: [...path.edges, edge], strength });
      }
    }
  }
  return paths;
}

export interface RankedEvidence {
  node: EvidenceNode & { diagnostic: string };
  reasons: {
    lexical: number;
    path?: EvidencePath;
    reporterScope: boolean;
    importance: number;
    protected: boolean;
  };
}

type Strategy = 'importance' | 'lexical' | 'graph';

export function rankEvidence(graph: EvidenceGraph, strategy: Strategy = 'graph'): RankedEvidence[] {
  const diagnostics = [...graph.nodes.values()]
    .filter((node): node is RankedEvidence['node'] => node.diagnostic !== undefined);
  const signals = [...graph.nodes.values()].filter((node) => node.intent !== undefined);
  // An annotation is the primary query signal. Bound the number and length of
  // queries while sampling across the recording when there are many signals.
  const annotations = signals.filter(({ event }) => event.type === 'annotation');
  const prioritized = annotations.some(({ intent }) => intent?.trim()) ? annotations : signals;
  const sample = prioritized.length <= 8 ? prioritized :
    Array.from({ length: 8 }, (_, i) => prioritized[Math.floor(i * (prioritized.length - 1) / 7)]!);
  const scopes = new Set(sample.map((node) => node.scope));
  const inScope = (node: EvidenceNode) => scopes.size === 0 || scopes.has(undefined) || scopes.has(node.scope);
  const lexical = new Map<string, number>();
  if (strategy !== 'importance' && sample.some((node) => node.intent)) {
    const queries = sample.map((signal) => ({
      signal, query: tokenize(signal.intent ?? '').slice(0, 96),
    }));
    const index = new BM25(
      diagnostics.map(({ event, diagnostic }) => [event.id, diagnostic]),
      new Set(queries.flatMap(({ query }) => query)),
    );
    for (const { signal, query } of queries) {
      for (const [id, score] of index.scores(query, (id) => signal.scope === undefined || graph.nodes.get(id)?.scope === signal.scope)) {
        lexical.set(id, Math.max(lexical.get(id) ?? 0, score));
      }
    }
  }

  const rows: RankedEvidence[] = diagnostics.map((node) => ({ node, reasons: {
    lexical: lexical.get(node.event.id) ?? 0,
    reporterScope: inScope(node),
    importance: Number.isFinite(node.event.importance) ? node.event.importance : 0,
    protected: isProtected(node.event),
  } }));
  const fallback = (a: RankedEvidence, b: RankedEvidence) =>
    b.reasons.importance - a.reasons.importance ||
    Number(b.reasons.protected) - Number(a.reasons.protected) ||
    compareEvents(a.node.event, b.node.event);
  if (strategy === 'importance') return rows.sort(fallback);

  const lexicalOrder = (a: RankedEvidence, b: RankedEvidence) => b.reasons.lexical - a.reasons.lexical || fallback(a, b);
  rows.sort(lexicalOrder);
  if (strategy === 'lexical') return rows;

  // Use distinct lexical anchors so a repetition flood cannot spend all seeds.
  const anchorMessages = new Set<string>();
  const anchors = sample.map(({ event }) => event.id);
  for (const row of rows) {
    if (anchorMessages.size === 6) break;
    if (!row.reasons.reporterScope || (sample.length && !row.reasons.lexical)) continue;
    // Weak diagnostics cannot self-promote by seeding neighboring warnings.
    if (!sample.length && row.reasons.importance < 80) continue;
    if (anchorMessages.has(row.node.diagnostic)) continue;
    anchorMessages.add(row.node.diagnostic);
    anchors.push(row.node.event.id);
  }
  const paths = traverseEvidence(graph, anchors);
  for (const row of rows) row.reasons.path = paths.get(row.node.event.id);

  // Order by evidence tier before using magnitude. A direct recorded link
  // from a seed is as eligible as a lexical match. Weak context can promote
  // a failure, while proximity alone cannot promote an incidental warning.
  const tier = ({ reasons }: RankedEvidence) => {
    const path = reasons.path;
    if (reasons.lexical > 0 || path?.edges.every((edge) => edge.provenance === 'recorded')) return 3;
    if (reasons.reporterScope && reasons.importance >= 80) return 2;
    return reasons.reporterScope ? 1 : 0;
  };
  return rows.sort((a, b) => tier(b) - tier(a) ||
    b.reasons.lexical - a.reasons.lexical ||
    (tier(a) >= 2 ? (b.reasons.path?.strength ?? 0) - (a.reasons.path?.strength ?? 0) : 0) ||
    fallback(a, b));
}

export function retrieveEvidence(events: readonly SessionEvent[], sessionId: string) {
  return rankEvidence(buildEvidenceGraph(events, sessionId));
}

/** Return related observations for local inspection. Edge provenance describes
 * the association, while each node refers to a recorded observation. */
export function evidenceChains(rows: readonly RankedEvidence[], limit = 3) {
  return rows.filter(({ reasons }) => reasons.path).slice(0, limit).map(({ node, reasons }) => {
    const { anchorId, edges, strength } = reasons.path!;
    const eventIds = [anchorId];
    for (const edge of edges) {
      eventIds.push(edge.sourceId === eventIds.at(-1) ? edge.targetId : edge.sourceId);
    }
    return {
      anchorId, eventIds, edges, strength,
      missingRecordedAssociation: edges.some(({ provenance }) => provenance === 'inferred'),
      observation: node.diagnostic,
    };
  });
}
