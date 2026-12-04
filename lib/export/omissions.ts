/**
 * Omissions ledger for exported sessions.
 *
 * Every level above L0 is a summary, but nothing in report.md used to say so:
 * a reader, human or an LLM handed the file, cannot tell "the user never
 * sent that request" from "the request was trimmed away". They read a shorter
 * timeline and conclude the evidence was never captured.
 *
 * This module diffs the captured event list against the exported one, at the
 * level the user chose, and describes the difference in plain language: what
 * is missing, how much of it, and why it is missing. The report prints it above
 * the timeline, so the gap is visible before anything is read, not after.
 *
 * Pure: no chrome/DOM/network access, no input mutation, no global state.
 */

import type { AssetMeta, SessionEvent, VerbosityLevel } from '@/lib/session/types';

export interface OmissionGroup {
  /** Stable id for tests and UI (e.g. clicks, response-bodies). */
  id: string;
  /** What the reader is missing, in plural nouns. */
  label: string;
  /** How many items are affected. */
  count: number;
  /** One clause on why they are missing, for the table last column. */
  why: string;
}

export interface Omissions {
  level: VerbosityLevel;
  /** Events the session captured. */
  capturedEvents: number;
  /** Events the exported report renders. */
  reportedEvents: number;
  /** Groups of missing evidence, biggest first. Empty only at full fidelity. */
  groups: OmissionGroup[];
  /** Captured attachments that are not in the zip. */
  assetsExcluded: number;
}

function countByType(events: SessionEvent[]): Map<SessionEvent['type'], number> {
  const m = new Map<SessionEvent['type'], number>();
  for (const e of events) m.set(e.type, (m.get(e.type) ?? 0) + 1);
  return m;
}

/** Capture-weighted count: an event folded `repeat` times counts as that many. */
function weighRepeats(events: SessionEvent[], type: 'console' | 'error'): number {
  let total = 0;
  for (const e of events) {
    if (e.type !== type) continue;
    total += e.payload.repeat ?? 1;
  }
  return total;
}

/** Every asset id a list of events still points at. */
function referencedAssets(events: SessionEvent[]): Set<string> {
  const ids = new Set<string>();
  for (const e of events) {
    switch (e.type) {
      case 'screenshot':
        ids.add(e.payload.assetId);
        break;
      case 'annotation':
        if (e.payload.screenshotAssetId) ids.add(e.payload.screenshotAssetId);
        break;
      case 'voice-segment':
      case 'video-segment':
      case 'file-captured':
      case 'file-attached':
        if (e.payload.assetId) ids.add(e.payload.assetId);
        break;
      case 'net-request': {
        const req = e.payload.requestBody;
        const res = e.payload.responseBody;
        if (req?.assetId) ids.add(req.assetId);
        if (res?.assetId) ids.add(res.assetId);
        break;
      }
      default:
        break;
    }
  }
  return ids;
}

/** Body text stripped, summarised, or shortened between capture and export. */
function bodyLosses(
  full: SessionEvent[],
  trimmed: SessionEvent[],
): { dropped: number; summarised: number; truncated: number } {
  const beforeById = new Map<string, SessionEvent>();
  for (const e of full) {
    if (e.type === 'net-request') beforeById.set(e.payload.requestId, e);
  }

  let dropped = 0;
  let summarised = 0;
  let truncated = 0;
  for (const e of trimmed) {
    if (e.type !== 'net-request') continue;
    const p = e.payload;
    const prev = beforeById.get(p.requestId);
    const hadBody =
      prev != null &&
      prev.type === 'net-request' &&
      (prev.payload.requestBody?.text != null ||
        prev.payload.responseBody?.text != null);
    const hasBody =
      p.requestBody?.text != null || p.responseBody?.text != null;

    if (p.bodyShape && hadBody) summarised += 1;
    else if (hadBody && !hasBody) dropped += 1;

    if (p.requestBody?.truncated || p.responseBody?.truncated) truncated += 1;
  }
  return { dropped, summarised, truncated };
}

/**
 * Interactions whose element descriptor was reduced to the tag name alone:
 * the click is still listed, but the reader can no longer tell which element.
 */
function detailLosses(
  full: SessionEvent[],
  trimmed: SessionEvent[],
): number {
  const beforeWithSelector = new Map<string, boolean>();
  for (const e of full) {
    if (e.type !== 'click' && e.type !== 'input' && e.type !== 'key') continue;
    const d = e.payload.descriptor;
    if (!d) continue;
    beforeWithSelector.set(e.id, Boolean(d.selector));
  }
  let lost = 0;
  for (const e of trimmed) {
    if (e.type !== 'click' && e.type !== 'input' && e.type !== 'key') continue;
    if (beforeWithSelector.get(e.id) !== true) continue;
    if (!e.payload.descriptor?.selector) lost += 1;
  }
  return lost;
}

/**
 * Diff `full` against `trimmed` and describe what the export left out.
 *
 * Call it with the events as captured and the same events after `applyLevel`,
 * plus the session assets. Deterministic and free of side effects.
 */
export function computeOmissions(
  full: SessionEvent[],
  trimmed: SessionEvent[],
  level: VerbosityLevel,
  assets: AssetMeta[] = [],
): Omissions {
  const before = countByType(full);
  const after = countByType(trimmed);
  const groups: OmissionGroup[] = [];

  const dropped = (type: SessionEvent['type']): number =>
    Math.max(0, (before.get(type) ?? 0) - (after.get(type) ?? 0));

  const add = (group: OmissionGroup): void => {
    if (group.count > 0) groups.push(group);
  };

  add({
    id: 'clicks',
    label: 'Clicks',
    count: dropped('click'),
    why: 'trimmed at this level; L0 lists every one',
  });
  add({
    id: 'form-input',
    label: 'Form input values',
    count: dropped('input'),
    why: 'trimmed at this level; L0 lists every one',
  });
  add({
    id: 'keystrokes',
    label: 'Keystrokes',
    count: dropped('key'),
    why: 'trimmed at this level; L0 lists every one',
  });
  add({
    id: 'scrolling',
    label: 'Scroll positions',
    count: dropped('scroll'),
    why: 'trimmed at this level; L0 lists every one',
  });
  add({
    id: 'text-selection',
    label: 'Text selections',
    count: dropped('text-select'),
    why: 'trimmed at this level; L0 lists every one',
  });
  add({
    id: 'hover',
    label: 'Hover targets',
    count: dropped('hover'),
    why: 'full-fidelity-only signal',
  });

  add({
    id: 'console-logs',
    label: 'Console lines',
    count: Math.max(
      0,
      weighRepeats(full, 'console') - weighRepeats(trimmed, 'console'),
    ),
    why: 'duplicate lines folded into one, or trimmed',
  });
  add({
    id: 'errors',
    label: 'Repeated errors',
    count: Math.max(0, weighRepeats(full, 'error') - weighRepeats(trimmed, 'error')),
    why: 'repeats folded into one entry',
  });

  const losses = bodyLosses(full, trimmed);
  add({
    id: 'body-text',
    label: 'Request and response bodies',
    count: losses.dropped,
    why: 'removed at this level; L0 and L1 keep them',
  });
  add({
    id: 'body-shape',
    label: 'Requests with a body replaced by a shape',
    count: losses.summarised,
    why: 'keys kept, values dropped',
  });
  add({
    id: 'truncated-bodies',
    label: 'Requests with a truncated body',
    count: losses.truncated,
    why: 'longer than the inline cap',
  });

  let collapsed = 0;
  for (const e of trimmed) {
    if (e.type === 'net-request' && e.payload.collapsed) {
      collapsed += Math.max(0, e.payload.collapsed.count - 1);
    }
  }
  add({
    id: 'repeated-requests',
    label: 'Repeated requests',
    count: collapsed,
    why: 'identical repeats collapsed into one row',
  });
  add({
    id: 'network-requests',
    label: 'Network requests',
    count: dropped('net-request'),
    why: 'trimmed or collapsed at this level',
  });

  add({
    id: 'screenshots',
    label: 'Screenshots',
    count: dropped('screenshot'),
    why: 'only key moments kept at this level',
  });

  add({
    id: 'element-detail',
    label: 'Element selectors',
    count: detailLosses(full, trimmed),
    why: 'interactions kept, element detail reduced to the tag',
  });

  const videosBefore = full.filter(
    (e) => e.type === 'video-segment' && e.payload.assetId != null,
  ).length;
  const videosAfter = trimmed.filter(
    (e) => e.type === 'video-segment' && e.payload.assetId != null,
  ).length;
  add({
    id: 'video-files',
    label: 'Video recordings',
    count: Math.max(0, videosBefore - videosAfter),
    why: 'the segment row stays; its file does not',
  });

  const stillUsed = referencedAssets(trimmed);
  let assetsExcluded = 0;
  for (const a of assets) if (!stillUsed.has(a.id)) assetsExcluded += 1;

  groups.sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));

  return {
    level,
    capturedEvents: full.length,
    reportedEvents: trimmed.length,
    groups,
    assetsExcluded,
  };
}

/** True when the export dropped or compacted nothing. */
export function isComplete(o: Omissions): boolean {
  return o.groups.length === 0 && o.assetsExcluded === 0;
}

/** One-line description for the export UI. */
export function describeOmissions(o: Omissions): string {
  if (isComplete(o)) return 'Full fidelity: nothing omitted';
  const total = o.groups.reduce((sum, g) => sum + g.count, 0);
  const items = total === 1 ? '1 item' : total + ' items';
  const kinds = o.groups.length === 1 ? '1 kind' : o.groups.length + ' kinds';
  return 'Omits ' + items + ' across ' + kinds;
}
