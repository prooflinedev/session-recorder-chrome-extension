import type { ElementDescriptor, FreezePayload, FreezeScript } from '@/lib/session/types';

/** Below this a response is not worth reporting. */
export const FREEZE_THRESHOLD_MS = 200;
export const FREEZE_SCRIPT_CAP = 3;
/** Quiet period after the last performance entry before busy-page evidence is built. */
const FREEZE_IDLE_MS = 300;
/** Flush at least this often under continuous jank, which never goes quiet. */
const FREEZE_MAX_WAIT_MS = 5000;
/** Long frames closer than this belong to the same busy episode. */
const FREEZE_MERGE_GAP_MS = 1000;

/** How long to wait before flushing a buffer whose oldest entry arrived at `since`. */
export function freezeFlushDelay(since: number, now: number): number {
  return Math.min(FREEZE_IDLE_MS, Math.max(0, since + FREEZE_MAX_WAIT_MS - now));
}

export interface EventTimingLike {
  name: string;
  interactionId: number;
  startTime: number;
  duration: number;
  processingStart: number;
  processingEnd: number;
  descriptor?: ElementDescriptor;
}

export interface FrameLike {
  startTime: number;
  duration: number;
  blockingDuration: number;
  scripts: { sourceURL: string; sourceFunctionName: string; invoker: string; duration: number }[];
}

export interface BuiltFreeze {
  /** performance.now()-relative. */
  startTime: number;
  payload: FreezePayload;
}

const ms = (n: number) => Math.max(0, Math.round(n));
const overlaps = (f: FrameLike, a: number, b: number) =>
  f.startTime <= b && f.startTime + f.duration >= a;

function scriptsOf(frames: FrameLike[]): FreezeScript[] {
  return frames
    .flatMap((f) => f.scripts)
    .map((s) => ({
      url: s.sourceURL || undefined,
      fn: s.sourceFunctionName || undefined,
      invoker: s.invoker || undefined,
      durationMs: ms(s.duration),
    }))
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, FREEZE_SCRIPT_CAP);
}

export function buildFreezes(events: EventTimingLike[], frames: FrameLike[]): BuiltFreeze[] {
  const groups = new Map<number, EventTimingLike[]>();
  for (const e of events) {
    if (e.interactionId === 0) continue;
    groups.set(e.interactionId, [...(groups.get(e.interactionId) ?? []), e]);
  }

  const out: BuiltFreeze[] = [];
  const spans: [number, number][] = [];
  for (const g of groups.values()) {
    // The whole interaction runs from its first event (often pointerdown) to the last paint.
    const start = Math.min(...g.map((e) => e.startTime));
    const end = Math.max(...g.map((e) => e.startTime + e.duration));
    if (end - start < FREEZE_THRESHOLD_MS) continue;
    const rep =
      g.find((e) => e.name === 'click' || e.name === 'keydown') ??
      g.reduce((a, b) => (b.duration > a.duration ? b : a));
    spans.push([start, end]);
    const durationMs = ms(end - start);
    // Handlers of every event in the interaction (a slow pointerdown too) count as processing.
    const firstHandler = Math.min(...g.map((e) => e.processingStart));
    const inputDelayMs = ms(firstHandler - start);
    const processingMs = ms(Math.max(...g.map((e) => e.processingEnd)) - firstHandler);
    out.push({
      startTime: start,
      payload: {
        cause: 'interaction',
        durationMs,
        interaction: {
          eventType: rep.name,
          descriptor: rep.descriptor,
          inputDelayMs,
          processingMs,
          presentationMs: ms(durationMs - inputDelayMs - processingMs),
        },
        scripts: scriptsOf(frames.filter((f) => overlaps(f, start, end))),
      },
    });
  }

  // Long frames with no input behind them; back-to-back ones are one busy episode, not one line each.
  const busy = frames
    .filter((f) => f.blockingDuration >= FREEZE_THRESHOLD_MS && !spans.some(([a, b]) => overlaps(f, a, b)))
    .sort((a, b) => a.startTime - b.startTime);
  const episodes: FrameLike[][] = [];
  for (const f of busy) {
    const last = episodes.at(-1)?.at(-1);
    if (last && f.startTime - (last.startTime + last.duration) < FREEZE_MERGE_GAP_MS) episodes.at(-1)!.push(f);
    else episodes.push([f]);
  }
  for (const ep of episodes) {
    out.push({
      startTime: ep[0]!.startTime,
      payload: {
        cause: 'page',
        durationMs: ms(ep.reduce((sum, f) => sum + f.blockingDuration, 0)),
        scripts: scriptsOf(ep),
      },
    });
  }

  return out.sort((a, b) => a.startTime - b.startTime);
}

const sec = (n: number) => `${(n / 1000).toFixed(1)} s`;

export function describeFreeze(p: FreezePayload): string {
  let text = `PAGE BUSY ${sec(p.durationMs)}`;
  const i = p.interaction;
  if (p.cause === 'interaction' && i) {
    const label = i.descriptor?.text || i.descriptor?.ariaLabel;
    const selector = i.descriptor?.selector;
    text += ` after ${i.eventType === 'keydown' ? 'key press' : i.eventType}`;
    if (label) text += ` "${label}"`;
    if (selector) text += ` (${selector})`;
  }
  const top = p.scripts[0];
  if (top) {
    const file = top.url?.replace(/[?#].*$/, '').split('/').pop();
    text += ` — blocked by ${top.fn ?? top.invoker ?? 'unknown script'} (${file ? `${file}, ` : ''}${sec(top.durationMs)})`;
  }
  return text;
}

/** `url` masks a bare URL; `text` masks URLs inside free text (an invoker may be either). */
export function redactFreeze(
  p: FreezePayload,
  redact: { url: (url: string) => string; text: (text: string) => string },
): FreezePayload {
  return {
    ...p,
    scripts: p.scripts.map((s) => ({
      ...s,
      ...(s.url === undefined ? {} : { url: redact.url(s.url) }),
      ...(s.invoker === undefined ? {} : { invoker: redact.text(s.invoker) }),
    })),
  };
}
