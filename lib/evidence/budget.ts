import { formatClock } from '@/lib/export/markdown';
import { excerptPrefix } from './graph';
import type { RankedEvidence } from './retrieve';

export const ANNOTATIONS_HEADING = 'ANNOTATIONS — primary reported concerns';
export const NOTES_HEADING = 'NOTES AND NARRATION — reporter context';
export const TIMELINE_HEADING = 'INTERACTION TIMELINE — reproduction context';
export const DIAGNOSTICS_HEADING = 'BACKGROUND DIAGNOSTICS — include only if related to the reported concern';
export const DIAGNOSTICS_LIMIT = 6_000;

const encoder = new TextEncoder();
// Exclude the surrounding JSON quotes, which are reserved separately.
const serializedBytes = (text: string) => encoder.encode(JSON.stringify(text)).length - 2;

interface Group {
  row: RankedEvidence;
  count: number;
}

function occurrences({ event }: RankedEvidence['node']): number {
  if (event.type === 'error' || event.type === 'console') {
    const repeat = event.payload.repeat;
    if (typeof repeat === 'number' && Number.isSafeInteger(repeat) && repeat > 0) return repeat;
  }
  return 1;
}

export function selectDiagnostics(rows: readonly RankedEvidence[], limit = DIAGNOSTICS_LIMIT, maxGroups = 12, maxExcerpt = 750) {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const { diagnostic } = row.node;
    const group = groups.get(diagnostic);
    if (group) group.count += occurrences(row.node);
    else groups.set(diagnostic, { row, count: occurrences(row.node) });
  }
  const omission = (count: number) => `[${count} additional diagnostic groups omitted; full details are in the report.]`;
  const selected: RankedEvidence[] = [];
  const lines: string[] = [];
  // Reserve omission information up front and count exact JSON-escaped field
  // bytes, including the managed field heading and every line separator.
  let chars = limit - omission(groups.size).length - 1;
  let bytes = limit - serializedBytes(DIAGNOSTICS_HEADING + '\n\n') - 2 - serializedBytes(omission(groups.size) + '\n');
  for (const { row, count } of groups.values()) {
    if (selected.length >= maxGroups || chars < 64 || bytes < 64) break;
    const prefix = `[${formatClock(row.node.event.t)}] `;
    const suffix = count > 1 ? ` (repeated ${count} times)` : '';
    const available = Math.min(maxExcerpt, chars - prefix.length - suffix.length, bytes);
    let low = 0;
    let high = available;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const line = prefix + excerptPrefix(row.node.diagnostic, middle) + suffix;
      if (serializedBytes(line + '\n') <= bytes) low = middle;
      else high = middle - 1;
    }
    if (low < Math.min(64, row.node.diagnostic.length)) continue;
    const line = prefix + excerptPrefix(row.node.diagnostic, low) + suffix;
    selected.push(row);
    lines.push(line);
    chars -= line.length + 1;
    bytes -= serializedBytes(line + '\n');
  }
  const omitted = groups.size - selected.length;
  if (omitted) {
    const notice = omission(omitted);
    if (notice.length <= limit && serializedBytes(DIAGNOSTICS_HEADING + '\n\n' + notice) + 2 <= limit) lines.push(notice);
  }
  const empty = 'None recorded.';
  const text = lines.join('\n') || (!groups.size && serializedBytes(DIAGNOSTICS_HEADING + '\n\n' + empty) + 2 <= limit ? empty : '');
  return { text, selected, omitted };
}

/** Count both ends of a reporter excerpt inside its existing section allowance. */
export function excerptSection(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = '\n[...excerpt omitted...]\n';
  if (limit <= marker.length) return excerptPrefix(text, limit);
  let head = Math.floor((limit - marker.length) / 2);
  let tail = text.length - (limit - marker.length - head);
  if (/[\uD800-\uDBFF]/.test(text.charAt(head - 1))) head--;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(tail))) tail++;
  return text.slice(0, head) + marker + text.slice(tail);
}
