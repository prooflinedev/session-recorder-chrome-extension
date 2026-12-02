import type { CaptureSettings, NetBody, StreamOmissions } from '@/lib/session/types';
import { redactBody } from './redaction';

// CDP supplies a base64 buffered prefix plus subsequent base64 dataReceived chunks.
// The command reply can arrive after the first chunk. Keep the two parts separate.
export class InterruptedStream {
  private readonly later: Uint8Array;
  private laterUsed = 0;
  private overflow = false;
  private readonly prefix: Promise<Uint8Array | undefined>;

  constructor(
    readonly mime: string,
    readonly limit: number,
    command: Promise<Record<string, unknown>>,
  ) {
    this.later = new Uint8Array(limit);
    this.prefix = command.then(reply => {
      if (typeof reply.bufferedData === 'string') return this.decode(reply.bufferedData, limit);
    }).catch(() => undefined);
  }

  private decode(value: string, room: number): Uint8Array {
    const encodedLimit = 4 * Math.ceil(room / 3);
    const decoded = atob(value.slice(0, encodedLimit));
    if (decoded.length > room || value.length > encodedLimit) this.overflow = true;
    return Uint8Array.from(decoded.slice(0, room), c => c.charCodeAt(0));
  }

  append(value: string): void {
    const bytes = this.decode(value, this.limit - this.laterUsed);
    this.later.set(bytes, this.laterUsed);
    this.laterUsed += bytes.length;
  }

  async body(settings: CaptureSettings): Promise<NetBody> {
    const prefix = await this.prefix;
    const body: NetBody = { present: false, partial: true, mime: this.mime };
    if (!prefix) return body; // Without the prefix, later bytes may start within a record.
    const total = prefix.length + this.laterUsed;
    const bytes = new Uint8Array(Math.min(total, this.limit));
    bytes.set(prefix);
    bytes.set(this.later.subarray(0, bytes.length - prefix.length), prefix.length);
    if (total > this.limit || this.overflow) body.truncated = true;
    if (!settings.redactionEnabled) {
      // A cut code point or arbitrary non-UTF-8 byte must survive a round trip.
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      return { ...body, present: true, text: btoa(binary), base64: true };
    }

    const omissions: StreamOmissions = { metadataLines: 0, invalidRecords: 0, incompleteRecords: 0 };
    body.streamOmissions = omissions;
    const raw = new TextDecoder().decode(bytes);
    const sse = this.mime === 'text/event-stream';
    const frames = sse ? raw.replace(/\r\n?/g, '\n').split('\n\n') : raw.split('\n');
    if (frames.pop()) omissions.incompleteRecords++;

    const encoder = new TextEncoder();
    const output: string[] = [];
    let size = 0;
    for (const frame of frames) {
      if (!frame) continue;
      const data = sse ? eventData(frame, omissions) : frame;
      if (data === undefined) continue;
      let text: string;
      try {
        // Validate before invoking the shared redactor: its loose-JSON fallback
        // deliberately passes through lines that aren't valid JSON.
        JSON.parse(data);
        const safe = redactBody(data, 'application/json', settings.customRedaction);
        text = JSON.stringify(JSON.parse(safe.text));
      } catch {
        omissions.invalidRecords++;
        continue;
      }
      const record = sse ? 'data: ' + text + '\n\n' : text + '\n';
      size += encoder.encode(record).length;
      if (size > this.limit) {
        body.truncated = true;
        break;
      }
      output.push(record);
    }
    if (output.length) {
      body.present = true;
      body.text = output.join('');
    }
    return body;
  }
}

function eventData(frame: string, omissions: StreamOmissions): string | undefined {
  const data: string[] = [];
  for (const line of frame.split('\n')) {
    if (line === 'data') data.push('');
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    else if (line) omissions.metadataLines++;
  }
  return data.length ? data.join('\n') : undefined;
}
