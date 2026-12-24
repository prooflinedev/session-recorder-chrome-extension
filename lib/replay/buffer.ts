import type { RawEvent, SessionEvent } from '../session/types';
import { scoreEvent, PROTECTED_TYPES } from '../session/events';
import { newId } from '../util/ids';

export const REPLAY_WINDOW_MS = 120_000;
const ALLOWED = new Set(['click', 'input', 'scroll', 'key', 'hover', 'text-select', 'nav', 'spa-route', 'console', 'error', 'net-request', 'session-note']);

/** Owns serialized copies: callers cannot mutate retained events or snapshots. */
export class ReplayBuffer {
  private entries: { at: number; json: string; bytes: number; key?: string }[] = [];
  private bytes = 0;
  dropped = 0;
  constructor(private readonly maxBytes = 4 * 1024 * 1024, private readonly maxEvents = 10_000) {}

  prune(now: number): void {
    this.entries = this.entries.filter((entry) => {
      if (entry.at >= now - REPLAY_WINDOW_MS) return true;
      this.bytes -= entry.bytes;
      return false;
    });
  }

  add(raw: RawEvent, now: number, key?: string): void {
    this.prune(now);
    if (!ALLOWED.has(raw.type)) return;
    const at = Math.min(raw.at ?? now, now);
    if (!Number.isFinite(at) || at < now - REPLAY_WINDOW_MS) return;
    const json = JSON.stringify(raw);
    const bytes = new TextEncoder().encode(json).byteLength;
    if (bytes > this.maxBytes) { this.dropped++; return; }
    if (key) this.entries = this.entries.filter(entry => {
      if (entry.key !== key) return true;
      this.bytes -= entry.bytes;
      return false;
    });
    while (this.entries.length && (this.bytes + bytes > this.maxBytes || this.entries.length >= this.maxEvents)) {
      this.bytes -= this.entries.shift()!.bytes;
      this.dropped++;
    }
    this.entries.push({ at, json, bytes, key });
    this.bytes += bytes;
  }

  snapshot(sessionId: string, startedAt: number, now: number): SessionEvent[] {
    this.prune(now);
    return this.entries.slice().sort((a, b) => a.at - b.at).map(({ at, json }) => {
      const raw = JSON.parse(json) as RawEvent;
      return { id: newId('evt'), sessionId, t: Math.max(0, at - startedAt), tabId: raw.tabId,
        type: raw.type, payload: raw.payload, importance: scoreEvent(raw), protected: PROTECTED_TYPES.has(raw.type) } as SessionEvent;
    });
  }

  /** Transfer a linked tab's sanitized events without resetting their expiry or request keys. */
  moveTo(target: ReplayBuffer, now: number): void {
    this.prune(now);
    for (const { at, json, key } of this.entries) {
      target.add({ ...JSON.parse(json), at }, now, key);
    }
    target.dropped += this.dropped;
    this.clear();
  }

  clear(): void { this.entries = []; this.bytes = 0; this.dropped = 0; }
}
