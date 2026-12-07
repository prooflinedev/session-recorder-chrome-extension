import { IMPORTANCE_BASE } from '@/lib/session/events';
import type { Session, SessionEvent } from '@/lib/session/types';
import { openReportArchive } from './report-zip-archive';

type ReportSession = Pick<Session, 'name' | 'startedAt' | 'endedAt'>;

interface ImportedReport {
  session: ReportSession;
  host: string;
  events: SessionEvent[];
  screenshots: Map<string, Blob>;
}

const MAX_ZIP_BYTES = 50 * 1024 ** 2;
const MAX_DECODED_BYTES = 100 * 1024 ** 2;
const DATA_ERROR = 'The report contains invalid session data.';

function invalidData(): never {
  throw new Error(DATA_ERROR);
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalidData();
  return value as Record<string, unknown>;
}

function string(value: unknown): string {
  if (typeof value !== 'string') invalidData();
  return value;
}

function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalidData();
  return value;
}

function optionalString(value: unknown): void {
  if (value !== undefined) string(value);
}

// Check the fields consumed by the read-only timeline. Capture-only metadata
// stays opaque and is never passed to storage or back into the trimmer.
function readEvent(value: unknown): SessionEvent {
  const event = record(value);
  const type = string(event.type);
  if (!Object.hasOwn(IMPORTANCE_BASE, type) || number(event.t) < 0) invalidData();
  const payload = record(event.payload);
  switch (type) {
    case 'nav':
    case 'spa-route':
      string(payload.url);
      optionalString(payload.title);
      break;
    case 'click':
    case 'hover': {
      const descriptor = record(payload.descriptor);
      for (const key of ['text', 'ariaLabel', 'selector', 'tag', 'role', 'name']) {
        optionalString(descriptor[key]);
      }
      break;
    }
    case 'net-request':
      string(payload.method);
      string(payload.url);
      if (payload.collapsed !== undefined) {
        const collapsed = record(payload.collapsed);
        number(collapsed.count);
        if (!Array.isArray(collapsed.statuses)) invalidData();
        collapsed.statuses.forEach(number);
      }
      for (const key of ['requestBody', 'responseBody']) {
        if (payload[key] !== undefined) optionalString(record(payload[key]).text);
      }
      if (payload.bodyShape !== undefined) {
        const shape = record(payload.bodyShape);
        optionalString(shape.request);
        optionalString(shape.response);
      }
      break;
    case 'annotation':
      optionalString(payload.screenshotAssetId);
      if (!Array.isArray(payload.shapes)) invalidData();
      for (const shape of payload.shapes) {
        const { text, targetDescriptor } = record(shape);
        optionalString(text);
        if (targetDescriptor !== undefined) optionalString(record(targetDescriptor).selector);
      }
      break;
    case 'screenshot':
      optionalString(payload.assetId);
      optionalString(payload.contextText);
      break;
    case 'voice-segment':
      if (payload.transcript !== null) optionalString(payload.transcript);
      optionalString(payload.anchorContext);
      number(payload.tStart);
      number(payload.tEnd);
      break;
    case 'video-segment':
      number(payload.tStart);
      number(payload.tEnd);
      break;
    case 'input':
      string(payload.value);
      break;
    case 'key':
      string(payload.key);
      break;
    case 'console':
    case 'note':
    case 'session-note':
    case 'text-select':
      optionalString(payload.text);
      break;
    case 'error':
      string(payload.message);
      if (payload.repeat !== undefined) number(payload.repeat);
      break;
    case 'marker':
      string(payload.name);
      break;
    case 'file-attached':
    case 'file-captured':
      string(payload.fileName);
      break;
  }
  return event as unknown as SessionEvent;
}

async function readSessionFile(file: Blob): Promise<Omit<ImportedReport, 'screenshots'>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    invalidData();
  }
  const { session, events } = record(parsed);
  const { name, startedAt, endedAt, tabs } = record(session);
  if (!Array.isArray(events) || !Array.isArray(tabs)) invalidData();
  const firstUrl = tabs.map((tab) => record(tab).url).find((url) => typeof url === 'string' && url);
  let host = 'session';
  if (typeof firstUrl === 'string') {
    try {
      host = new URL(firstUrl).host || host;
    } catch {
      // An exported URL can be redacted or incomplete.
    }
  }
  return {
    session: { name: string(name), startedAt: number(startedAt), endedAt: endedAt == null ? undefined : number(endedAt) },
    host,
    events: events.map(readEvent),
  };
}

/** Read only the entries needed to display a ZIP emitted by the extension. */
export async function readReportZip(
  archive: Blob,
  { maxZipBytes = MAX_ZIP_BYTES, maxDecodedBytes = MAX_DECODED_BYTES } = {},
): Promise<ImportedReport> {
  const files = await openReportArchive(archive, maxZipBytes, maxDecodedBytes);
  const manifest = files.read('session.json');
  if (!manifest) throw new Error('The report ZIP is missing session.json.');
  const report = await readSessionFile(manifest);
  const screenshots = new Map<string, Blob>();
  const inspected = new Set<string>();
  for (const event of report.events) {
    const path = event.type === 'screenshot' ? event.payload.assetId
      : event.type === 'annotation' ? event.payload.screenshotAssetId : undefined;
    if (!path || inspected.has(path)) continue;
    inspected.add(path);
    // The exporter deduplicates bytes across asset kinds, so a screenshot can
    // legitimately reference a file captured earlier in the recording.
    const image = files.read(path);
    if (!image) continue;
    const signature = new Uint8Array(await image.slice(0, 8).arrayBuffer());
    if (signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff) {
      screenshots.set(path, image.slice(0, image.size, 'image/jpeg'));
    } else if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, i) => signature[i] === byte)) {
      screenshots.set(path, image.slice(0, image.size, 'image/png'));
    }
  }
  return { ...report, screenshots };
}
