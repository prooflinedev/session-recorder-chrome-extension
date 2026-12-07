/**
 * Persistence for recorded sessions: typed CRUD for sessions, events and
 * assets, plus the batched `EventWriter` used by the background capture funnel.
 *
 * Chrome keeps recordings in IndexedDB (./idb). Safari keeps them in the
 * extension's own storage (./extension): Safari gives extension pages a new
 * origin every time it loads the extension, so IndexedDB there would start
 * empty after every install or update. The build picks one (both are small
 * and ship in each bundle).
 */

import type { Asset, AssetMeta, Session, SessionEvent } from '@/lib/session/types';
import * as idb from './idb';
import * as extension from './extension';
import { migrateIndexedDbToExtensionStorage } from './migrate';

const store = import.meta.env.BROWSER === 'safari' ? extension : idb;

export function createSession(s: Session): Promise<void> {
  return store.createSession(s);
}
export function updateSession(s: Session): Promise<void> {
  return store.updateSession(s);
}
export function getSession(id: string): Promise<Session | undefined> {
  return store.getSession(id);
}
export function renameSessionIfUnchanged(id: string, previousName: string, name: string): Promise<Session | undefined> {
  return store.renameSessionIfUnchanged(id, previousName, name);
}
export function listSessions(): Promise<Session[]> {
  return store.listSessions();
}
export function deleteSession(id: string): Promise<void> {
  return store.deleteSession(id);
}
export function appendEvents(events: SessionEvent[]): Promise<void> {
  return store.appendEvents(events);
}
export function getEvents(sessionId: string): Promise<SessionEvent[]> {
  return store.getEvents(sessionId);
}
export function putAsset(a: Asset): Promise<void> {
  return store.putAsset(a);
}
export function getAsset(id: string): Promise<Asset | undefined> {
  return store.getAsset(id);
}
export function getAssets(sessionId: string): Promise<Asset[]> {
  return store.getAssets(sessionId);
}
export function getAssetsMeta(sessionId: string): Promise<AssetMeta[]> {
  return store.getAssetsMeta(sessionId);
}

/**
 * Safari: move recordings an earlier build left in this origin's IndexedDB
 * into the extension's storage. Run once at background startup; a no-op in
 * Chrome and once the database is gone.
 */
export function migrateLegacyStorage(): Promise<number> {
  return import.meta.env.BROWSER === 'safari' ? migrateIndexedDbToExtensionStorage() : Promise.resolve(0);
}

// ----------------------------------------------------------------------------
// Storage estimate
// ----------------------------------------------------------------------------

/** Usage and quota: the browser's estimate, or the extension storage's own count. */
export async function storageEstimate(): Promise<{
  usage: number;
  quota: number;
}> {
  let usage = 0;
  let quota = 0;
  try {
    const est = await navigator.storage?.estimate?.();
    usage = est?.usage ?? 0;
    quota = est?.quota ?? 0;
  } catch {
    /* not available */
  }
  if (store === extension) usage = (await extension.bytesInUse()) ?? usage;
  return { usage, quota };
}

// ----------------------------------------------------------------------------
// EventWriter
// ----------------------------------------------------------------------------

/**
 * In-memory buffer for events, flushed to storage in batches. Auto-flushes
 * when `maxBatch` events are buffered or after `flushMs` of inactivity, so the
 * background funnel never blocks on a write per event.
 */
export class EventWriter {
  private buffer: SessionEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly flushMs: number;
  private readonly maxBatch: number;
  private readonly onFlush: ((n: number) => void) | undefined;
  /** Serializes flushes so batches are written in order. */
  private chain: Promise<void> = Promise.resolve();

  constructor(opts?: {
    flushMs?: number;
    maxBatch?: number;
    onFlush?: (n: number) => void;
  }) {
    this.flushMs = opts?.flushMs ?? 1000;
    this.maxBatch = opts?.maxBatch ?? 50;
    this.onFlush = opts?.onFlush;
  }

  /** Buffer an event; auto-flush when full, else arm the idle timer. */
  add(e: SessionEvent): void {
    this.buffer.push(e);
    if (this.buffer.length >= this.maxBatch) {
      void this.flush();
    } else if (this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush();
      }, this.flushMs);
    }
  }

  /** Force-write all buffered events now. */
  flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.buffer.length === 0) return this.chain;

    const batch = this.buffer;
    this.buffer = [];

    this.chain = this.chain
      .then(() => appendEvents(batch))
      .then(() => {
        this.onFlush?.(batch.length);
      });
    return this.chain;
  }

  size(): number {
    return this.buffer.length;
  }

  /** Clear the timer and flush any pending events (best-effort). */
  dispose(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    void this.flush();
  }
}
