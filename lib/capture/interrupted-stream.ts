import type { CaptureSettings, NetBody } from '@/lib/session/types';
import { redactBody } from './redaction';

// Preserve a bounded prefix even if dataReceived arrives before the command reply.
export class InterruptedStream {
  private readonly later: Uint8Array;
  private laterUsed = 0;
  private overflow = false;
  private readonly prefix: Promise<Uint8Array | undefined>;

  constructor(readonly mime: string, readonly limit: number, command: Promise<Record<string, unknown>>) {
    this.later = new Uint8Array(limit);
    this.prefix = command.then(reply => typeof reply.bufferedData === 'string'
      ? this.decode(reply.bufferedData, limit) : undefined).catch(() => undefined);
  }

  private decode(value: string, room: number): Uint8Array {
    const decoded = atob(value.slice(0, 4 * Math.ceil(room / 3)));
    if (decoded.length > room || value.length > 4 * Math.ceil(room / 3)) this.overflow = true;
    return Uint8Array.from(decoded.slice(0, room), c => c.charCodeAt(0));
  }

  append(value: string): void {
    const bytes = this.decode(value, this.limit - this.laterUsed);
    this.later.set(bytes, this.laterUsed);
    this.laterUsed += bytes.length;
  }

  async body(settings: CaptureSettings): Promise<NetBody | undefined> {
    const prefix = await this.prefix;
    if (!prefix) return undefined;
    const length = Math.min(this.limit, prefix.length + this.laterUsed);
    const bytes = new Uint8Array(length);
    bytes.set(prefix);
    bytes.set(this.later.subarray(0, length - prefix.length), prefix.length);
    // stream:true leaves an unfinished UTF-8 code point out of the decoded prefix.
    const raw = new TextDecoder().decode(bytes, { stream: true });
    const sse = this.mime === 'text/event-stream';
    const frames = sse ? raw.replace(/\r\n?/g, '\n').split('\n\n') : raw.split('\n');
    frames.pop(); // Only terminated records are evidence.
    let text = '';
    let outputBytes = 0;
    for (const frame of frames) {
      const data = sse ? frame.split('\n').filter(l => l === 'data' || l.startsWith('data:'))
        .map(l => l.slice(5).replace(/^ /, '')).join('\n') : frame;
      if (!data) continue;
      let record = frame;
      if (!sse || settings.redactionEnabled) {
        try {
          JSON.parse(data);
          if (settings.redactionEnabled) {
            const safe = redactBody(data, 'application/json', settings.customRedaction);
            const json = JSON.stringify(JSON.parse(safe.text));
            // Under redaction, keep only validated event data, omitting free-form metadata.
            record = sse ? 'data: ' + json : safe.redacted ? json : frame;
          }
        } catch { continue; }
      }
      const line = record + (sse ? '\n\n' : '\n');
      outputBytes += new TextEncoder().encode(line).length;
      if (outputBytes > this.limit) { this.overflow = true; break; }
      text += line;
    }
    return { present: !!text, partial: true, mime: this.mime, ...(text && { text }),
      ...(this.overflow || prefix.length + this.laterUsed > this.limit ? { truncated: true } : {}) };
  }
}
