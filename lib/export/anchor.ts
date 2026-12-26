/**
 * Smart narration anchoring (pure).
 *
 * Voice narration is only useful if the reader knows WHAT the user was doing as
 * they spoke. Each voice-segment is stamped at the moment its first word was
 * said, so we can look at the events overlapping that window and describe the
 * most relevant one ("while clicking 'Checkout'", "while on /cart", "as a 500
 * error fired"). The renderer prepends this to the narration line.
 */
import { checkedState } from '@/lib/session/events';
import type { NetRequestPayload, SessionEvent } from '@/lib/session/types';
import { graphqlErrorText, graphqlOf, operationLabel } from './graphql';

/** A short human phrase for what an event represents, or undefined if dull. */
export function briefEventLabel(e: SessionEvent): string | undefined {
  switch (e.type) {
    case 'click': {
      const d = e.payload.descriptor;
      const label = d.text || d.ariaLabel || d.name || d.selector || d.tag;
      return label ? `clicking ${quote(label)}` : 'clicking';
    }
    case 'input': {
      const d = e.payload.descriptor;
      const state = checkedState(e.payload);
      if (state) {
        const what = d.text || d.ariaLabel || d.name || d.selector;
        const verb = state === 'checked' ? 'checking' : 'unchecking';
        return what ? `${verb} ${quote(what)}` : verb;
      }
      const name = d.ariaLabel || d.name || d.text || d.selector;
      return name ? `typing in ${quote(name)}` : 'typing';
    }
    case 'nav':
    case 'spa-route':
      return `on ${pathOf(e.payload.url)}`;
    case 'error':
      return `as an error fired (${clip(e.payload.message, 48)})`;
    case 'net-request': {
      const p = e.payload as NetRequestPayload;
      if (p.failed || (typeof p.status === 'number' && p.status >= 400)) {
        return `as ${p.status ?? 'a failed'} ${p.method} ${pathOf(p.url)} returned`;
      }
      const gql = graphqlOf(p);
      if (gql?.errors) {
        return `as GraphQL ${operationLabel(gql)} returned ${graphqlErrorText(gql)}`;
      }
      return undefined;
    }
    case 'annotation':
      return 'while annotating';
    case 'file-captured':
    case 'file-attached':
      return `around the file ${quote(e.payload.fileName)}`;
    default:
      return undefined;
  }
}

// Priority when several events sit inside a segment's window (higher first).
const PRIORITY: Partial<Record<SessionEvent['type'], number>> = {
  error: 6,
  annotation: 5,
  click: 4,
  'net-request': 3,
  nav: 3,
  'spa-route': 3,
  'file-captured': 2,
  'file-attached': 2,
  input: 1,
};

const WINDOW_MS = 1500;

/**
 * How long after a click the checkbox change it made can be recorded: the
 * recorder flushes a field change after an 800ms debounce
 * (entrypoints/interactions.content.ts), plus slack.
 */
const CLICK_TO_CHANGE_MS = 1000;

type ClickEvent = Extract<SessionEvent, { type: 'click' }>;
type InputEvent = Extract<SessionEvent, { type: 'input' }>;

/**
 * The checkbox change `click` made, if any: the first one recorded on the same
 * control (same selector and label text: sibling radios without ids can share
 * a selector) after the click, within the input debounce. A change
 * in the click's own millisecond is excluded: the click flushed it, so an
 * earlier click made it. Timestamps decide this because the store does not keep
 * a stable order for events that share a millisecond.
 * Clicking a box's <label> also dispatches a click on the box itself, so label
 * clicks are covered without matching on text.
 */
function changeMadeBy(click: ClickEvent, changes: InputEvent[]): InputEvent | undefined {
  const selector = click.payload.descriptor.selector;
  if (!selector) return undefined;
  let first: InputEvent | undefined;
  for (const c of changes) {
    const dt = c.t - click.t;
    if (dt <= 0 || dt > CLICK_TO_CHANGE_MS) continue;
    const d = c.payload.descriptor;
    if (c.tabId !== click.tabId || d.selector !== selector) continue;
    if (d.text !== click.payload.descriptor.text) continue;
    if (!first || c.t < first.t) first = c;
  }
  return first;
}

/**
 * For each voice-segment event id, the anchor phrase describing what the user
 * was doing while speaking it. Events within ±1.5s of the segment window are
 * considered; the highest-priority one wins.
 */
export function buildAnchorMap(events: SessionEvent[]): Map<string, string> {
  const out = new Map<string, string>();
  const voices = events.filter((e) => e.type === 'voice-segment');
  if (voices.length === 0) return out;

  // A click that ticked or cleared a box reads as that change, which says how
  // the box ended up. The click keeps its own priority and timing; the change
  // event itself keeps the low input priority, so it never outranks a click.
  const changes = events.filter(
    (e): e is InputEvent => e.type === 'input' && checkedState(e.payload) !== undefined,
  );
  const labelOf = (e: SessionEvent): string | undefined => {
    const change = e.type === 'click' ? changeMadeBy(e, changes) : undefined;
    return briefEventLabel(change ?? e);
  };

  for (const v of voices) {
    if (v.type !== 'voice-segment') continue;
    const from = v.payload.tStart - WINDOW_MS;
    const to = v.payload.tEnd + WINDOW_MS;
    let best: { pr: number; dist: number; label: string } | undefined;
    for (const e of events) {
      if (e.type === 'voice-segment') continue;
      if (e.t < from || e.t > to) continue;
      const pr = PRIORITY[e.type] ?? 0;
      if (pr === 0) continue;
      const label = labelOf(e);
      if (!label) continue;
      const dist = Math.abs(e.t - v.payload.tStart);
      if (!best || pr > best.pr || (pr === best.pr && dist < best.dist)) {
        best = { pr, dist, label };
      }
    }
    if (best) out.set(v.id, best.label);
  }
  return out;
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname || '/';
  } catch {
    const q = url.indexOf('?');
    return q >= 0 ? url.slice(0, q) : url;
  }
}

function quote(s: string): string {
  const t = clip(s, 40);
  return `"${t}"`;
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}
