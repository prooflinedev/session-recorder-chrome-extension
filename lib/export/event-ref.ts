/**
 * Stable event anchors for `report.md` (pure).
 *
 * `[mm:ss]` is for humans: it floors to whole seconds, so several events can
 * share one mark and a citation like "at [00:03]" cannot name a single event.
 * A ref is a short, stable handle for one event id. The renderer appends it to
 * the event's line as ` ^ref`, so a reviewer (or an LLM) can cite
 * `[00:03] ^V1StGX` and a tool can map the citation back to exactly one event.
 *
 * A ref is the shortest prefix of the id's random part (the text after the
 * `evt_` type prefix) that no other id in the RECORDING shares, and never
 * shorter than {@link MIN_REF_LENGTH}. Uniqueness is computed against every
 * event id recorded, not just the ones that survived trimming, so:
 * - the same event gets the same ref at every verbosity level, and
 * - a ref cannot quietly start matching a different event that was trimmed
 *   out of this export.
 * When no prefix is unique (one body is a prefix of another, or ids repeat),
 * the full id is used instead.
 */

/** Shortest ref length we emit for real (nanoid) ids. */
export const MIN_REF_LENGTH = 6;

/** Why a citation did or did not resolve. */
export type EventRefStatus = 'resolved' | 'ambiguous' | 'missing' | 'trimmed-away';

export interface EventRefResolution {
  status: EventRefStatus;
  /** The cited ref, normalized (leading `^` removed). */
  ref: string;
  /**
   * Matching event ids. Exactly one for `resolved` and `trimmed-away`, two or
   * more for `ambiguous` (every candidate, never a guessed first match), none
   * for `missing`.
   */
  candidates: string[];
}

/** The random part of an id: `evt_V1StGX…` → `V1StGX…`. */
export function idBody(id: string): string {
  const cut = id.indexOf('_');
  return cut > 0 ? id.slice(cut + 1) : id;
}

/**
 * Assign a ref to every id in `ids` (one entry per distinct id).
 *
 * @param ids Every event id in the recording, before trimming.
 */
export function assignEventRefs(ids: readonly string[]): Map<string, string> {
  const unique = [...new Set(ids)];
  const bodies = unique.map(idBody);
  // Sorting puts the ids that share the longest prefix with a given body next
  // to it, so comparing neighbours is enough to find the needed length.
  const order = bodies
    .map((body, index) => ({ body, index }))
    .sort((a, b) => (a.body < b.body ? -1 : a.body > b.body ? 1 : 0));

  const refs = new Map<string, string>();
  order.forEach(({ body, index }, pos) => {
    const prev = order[pos - 1]?.body;
    const next = order[pos + 1]?.body;
    const shared = Math.max(
      prev == null ? 0 : commonPrefix(body, prev),
      next == null ? 0 : commonPrefix(body, next),
    );
    const id = unique[index] as string;
    // A body fully contained in a neighbour (or equal to one) has no unique
    // prefix of its own: fall back to the full id.
    if (shared >= body.length) {
      refs.set(id, id);
      return;
    }
    const length = Math.min(body.length, Math.max(MIN_REF_LENGTH, shared + 1));
    refs.set(id, body.slice(0, length));
  });
  return refs;
}

/**
 * Resolve a cited ref to an event.
 *
 * @param ref The citation (`^V1StGX`, `V1StGX` or a full event id).
 * @param exportedIds Ids of the events in the export being checked
 *   (`session.json`'s `events`).
 * @param recordingIds Every id in the recording, if known. Lets a ref for an
 *   event that was trimmed out report `trimmed-away` instead of `missing`.
 */
export function resolveEventRef(
  ref: string,
  exportedIds: readonly string[],
  recordingIds?: readonly string[],
): EventRefResolution {
  const cited = ref.trim().replace(/^\^/, '');
  const exported = new Set(exportedIds);
  const universe = [...new Set([...exportedIds, ...(recordingIds ?? [])])];

  const done = (status: EventRefStatus, candidates: string[]): EventRefResolution => ({
    status,
    ref: cited,
    candidates,
  });
  const located = (id: string) =>
    done(exported.has(id) ? 'resolved' : 'trimmed-away', [id]);

  if (cited.length === 0) return done('missing', []);
  // A full id always wins: it is how ambiguous bodies are cited.
  if (universe.includes(cited)) return located(cited);

  const candidates = universe.filter((id) => idBody(id).startsWith(cited));
  if (candidates.length === 0) return done('missing', []);
  if (candidates.length > 1) return done('ambiguous', candidates.sort());
  return located(candidates[0] as string);
}

/**
 * The refs a rendered line ends with, in order. Refs are always appended at
 * the end of the line, so text earlier on the line is never read as a ref.
 */
export function refsInLine(line: string): string[] {
  const tail = TRAILING_REFS.exec(line);
  if (!tail) return [];
  return (tail[1] as string).trim().split(' ').map((r) => r.slice(1));
}

const TRAILING_REFS = /((?: \^[A-Za-z0-9_-]+)+)$/;

function commonPrefix(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) i += 1;
  return i;
}
