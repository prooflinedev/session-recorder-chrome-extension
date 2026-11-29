/**
 * Honest citation verification (pure). report.md clocks are second-granularity,
 * so a legacy `[mm:ss]` mark can name several events. Never pick a first match:
 * report every candidate id and reason, and emit SECOND_GRANULARITY_CLOCK when
 * the ambiguity rate exceeds 0.2. Stdlib only; one precompiled bounded regex,
 * ASCII digits, bounded input/matches, validated ids, no path from report text.
 */
import { formatClock } from './markdown';

/** Fixed literal: `[mm:ss]` or `[h:mm:ss]`, ASCII digits, bounded widths. */
const CLOCK_RE = /\[((?:[0-9]{1,9}:){1,2}[0-9]{2})\]/g;
const DIGITS_RE = /^[0-9]{1,9}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const MAX_REPORT_CHARS = 2_000_000;
export const MAX_CITATIONS = 10_000;
const AMBIGUITY_THRESHOLD = 0.2;

export class CitationInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CitationInputError';
  }
}

export type CitationReason = 'resolved' | 'ambiguous' | 'missing' | 'trimmed-away';
export type FindingCode = 'SECOND_GRANULARITY_CLOCK';

export interface CitationEvent {
  id: string;
  t: number; // ms from session start
  tStart?: number; // voice group anchors here instead of t
  // Both voice and video carry tStart, but only voice-segment runs are grouped.
  type?: string;
  // renderReport drops dictated voice (its text lives in the annotation), so it
  // must not produce a clock here either. Mirrors isDictatedSpeech in events.ts.
  dictation?: boolean;
}

export interface VerifyCitationsInput {
  report: string;
  visibleEvents: readonly CitationEvent[];
  allEvents?: readonly CitationEvent[]; // full set, for trimmed-away
}

export interface CitationResult {
  clock: string;
  reason: CitationReason;
  ids: string[]; // sole match, all colliding matches, or trimmed ids
}

export interface Finding {
  code: FindingCode;
  message: string;
  numerator: number;
  denominator: number;
  ambiguityRate: number;
}

export interface VerificationResult {
  citations: CitationResult[];
  findings: Finding[];
  ambiguityRate: number;
}

/** Parse an ASCII clock emitted by formatClock; null when invalid. */
export function parseClock(clock: string): number | null {
  if (typeof clock !== 'string' || clock.length === 0 || clock.length > 32) return null;
  const parts = clock.split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;
  for (const p of parts) if (!DIGITS_RE.test(p)) return null;
  // formatClock always emits a two-digit seconds field, a two-digit minutes
  // field, and at least two digits of minutes in the mm:ss form.
  if (parts[parts.length - 1]!.length !== 2) return null;
  if (parts.length === 2 && parts[0]!.length < 2) return null;
  if (parts.length === 3 && parts[1]!.length !== 2) return null;
  const nums = parts.map(Number);
  const sec = nums[nums.length - 1]!;
  if (sec > 59) return null; // formatClock always emits 00..59
  let totalSec: number;
  if (nums.length === 3) {
    const mm = nums[1]!;
    if (mm > 59) return null;
    totalSec = nums[0]! * 3600 + mm * 60 + sec;
  } else {
    totalSec = nums[0]! * 60 + sec;
  }
  if (!Number.isSafeInteger(totalSec) || totalSec > Number.MAX_SAFE_INTEGER / 1000) return null;
  return totalSec * 1000;
}

/** Distinct canonical `[mm:ss]` marks in report text; matchAll is stateless. */
export function extractClocks(report: string): string[] {
  if (typeof report !== 'string') throw new CitationInputError('report must be a string');
  if (report.length > MAX_REPORT_CHARS) {
    throw new CitationInputError(`report exceeds ${MAX_REPORT_CHARS} chars`);
  }
  const found = new Set<string>();
  let matches = 0;
  for (const m of report.matchAll(CLOCK_RE)) {
    // Bound total matches, not distinct clocks: repeated marks cost work too.
    if (++matches > MAX_CITATIONS) {
      throw new CitationInputError(`too many citations (max ${MAX_CITATIONS})`);
    }
    const clock = m[1]!;
    const parsed = parseClock(clock);
    // formatClock is the only producer; accept exactly the spellings it emits.
    if (parsed === null || formatClock(parsed) !== clock) continue;
    found.add(clock);
  }
  return [...found];
}

/** Mirror of renderReport.sortedEvents: dictated speech is never clocked. */
function isDictated(e: CitationEvent): boolean {
  return e.type === 'voice-segment' && e.dictation === true;
}

/**
 * renderReport emits ONE line for a run of >=2 consecutive voice-segment
 * events, grouped by type alone and stamped from the first member's
 * `tStart ?? t`. Only that leader anchors a clock; other members have no
 * rendered line even if they carry their own tStart. A singleton voice renders
 * at its e.t. Video segments also carry tStart but render at e.t, so they are
 * never grouped here.
 */
function isVoice(e: CitationEvent): boolean {
  return e.type === 'voice-segment';
}

/**
 * Clock order for run detection; copy so callers' arrays are never mutated.
 * Sort by t alone: renderReport does the same and relies on JS stable sort to
 * preserve stored order for equal t. An id tie-break here would pick a
 * different voice-run leader than the renderer at equal timestamps.
 */
function sortedCopy(events: readonly CitationEvent[]): CitationEvent[] {
  return [...events].sort((a, b) => a.t - b.t);
}

function voiceClockPlan(
  events: readonly CitationEvent[],
): { leaders: ReadonlySet<string>; hidden: ReadonlySet<string> } {
  const leaders = new Set<string>();
  const hidden = new Set<string>();
  let i = 0;
  while (i < events.length) {
    if (!isVoice(events[i]!)) {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < events.length && isVoice(events[j]!)) j += 1;
    if (j - i >= 2) {
      leaders.add(events[i]!.id);
      for (let k = i + 1; k < j; k += 1) hidden.add(events[k]!.id);
    }
    i = j;
  }
  return { leaders, hidden };
}

function clockOf(e: CitationEvent, leaders: ReadonlySet<string>): string {
  return formatClock(leaders.has(e.id) && e.tStart !== undefined ? e.tStart : e.t);
}

function validateEvent(e: CitationEvent): void {
  if (!ID_RE.test(e.id)) {
    throw new CitationInputError(`invalid event id: ${JSON.stringify(e.id)}`);
  }
  if (!Number.isFinite(e.t) || e.t < 0) {
    throw new CitationInputError('invalid event timestamp');
  }
  if (e.tStart !== undefined && (!Number.isFinite(e.tStart) || e.tStart < 0)) {
    throw new CitationInputError('invalid event tStart');
  }
}

function indexByClock(
  events: readonly CitationEvent[],
): ReadonlyMap<string, readonly string[]> {
  // renderReport sorts by t before grouping; do the same (on a copy) so voice
  // runs and their leader clocks match the rendered order.
  const sorted = sortedCopy(events);
  const { leaders, hidden } = voiceClockPlan(sorted);
  const acc = new Map<string, string[]>();
  for (const e of sorted) {
    if (hidden.has(e.id)) continue; // no clock line rendered for this member
    const key = clockOf(e, leaders);
    const bucket = acc.get(key);
    if (bucket) bucket.push(e.id);
    else acc.set(key, [e.id]);
  }
  // Snapshot once so callers only observe frozen ids, never the mutable buckets.
  const out = new Map<string, readonly string[]>();
  for (const [key, ids] of acc) out.set(key, Object.freeze([...ids]));
  return out;
}

/** Verify every distinct clock cited in a report against the visible events. */
export function verifyCitations(input: VerifyCitationsInput): VerificationResult {
  const clocks = extractClocks(input.report);
  // Only the events renderReport actually clocks may vote on a citation.
  // Dictated voice is dropped there, so exclude it from both the visible and
  // full-stream candidate sets (the CLI forwards every stored event to us).
  const visibleInput = input.visibleEvents.filter((e) => !isDictated(e));
  const allInput = (input.allEvents ?? input.visibleEvents).filter(
    (e) => !isDictated(e),
  );
  for (const e of visibleInput) validateEvent(e);
  for (const e of allInput) validateEvent(e);

  const visible = indexByClock(visibleInput);
  const full = indexByClock(allInput);

  const citations: CitationResult[] = clocks.map((clock) => {
    const hits = visible.get(clock) ?? [];
    // Verdicts use the full stream: a trimmed second event sharing the clock
    // still makes the citation ambiguous, with every candidate id reported.
    const candidates = full.get(clock) ?? hits;
    if (candidates.length > 1) {
      return { clock, reason: 'ambiguous', ids: [...candidates].sort() };
    }
    if (hits.length === 1) return { clock, reason: 'resolved', ids: [hits[0]!] };
    if (candidates.length === 1) {
      return { clock, reason: 'trimmed-away', ids: [...candidates] };
    }
    return { clock, reason: 'missing', ids: [] };
  });

  const numerator = citations.filter((c) => c.reason === 'ambiguous').length;
  // Only clocks that resolve to visible events can be ambiguous; missing and
  // trimmed-away citations must not dilute the rate.
  const denominator = citations.filter(
    (c) => c.reason === 'resolved' || c.reason === 'ambiguous',
  ).length;
  const ambiguityRate = denominator === 0 ? 0 : numerator / denominator;
  const findings: Finding[] = [];
  if (ambiguityRate > AMBIGUITY_THRESHOLD) {
    findings.push({
      code: 'SECOND_GRANULARITY_CLOCK',
      message: `SECOND_GRANULARITY_CLOCK: ${numerator}/${denominator} (${(ambiguityRate * 100).toFixed(1)}%) cited clocks map to more than one visible event; legacy [mm:ss] citations do not uniquely resolve; unique resolution needs an event-id anchor not yet emitted in report.md.`,
      numerator,
      denominator,
      ambiguityRate,
    });
  }
  return { citations, findings, ambiguityRate };
}
