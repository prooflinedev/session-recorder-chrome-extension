import type { NetBody } from '@/lib/session/types';

/** Shared explanation for human readers of the report and HAR. */
export function partialBodyNote(body: NetBody): string {
  const notes = ['Partial response body (interrupted transfer).'];
  if (body.truncated) notes.push('Size limit reached.');
  const omissions = body.streamOmissions;
  if (omissions) {
    notes.push('Only complete JSON records are shown; formatting may differ from the wire.');
    if (omissions.metadataLines) notes.push(`SSE metadata lines omitted: ${omissions.metadataLines}.`);
    if (omissions.invalidRecords) notes.push(`Non-JSON records omitted: ${omissions.invalidRecords}.`);
    if (omissions.incompleteRecords) notes.push('Unterminated record omitted.');
    if (!body.present) notes.push('No complete JSON records retained.');
  } else if (!body.present) {
    notes.push('Stream bytes unavailable.');
  }
  return notes.join(' ');
}
