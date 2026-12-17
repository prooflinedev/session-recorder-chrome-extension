/**
 * Recording storage in the extension's own storage (`storage.local`), for
 * Safari (see ./index.ts).
 *
 * Safari gives extension pages a random `safari-web-extension://<UUID>` origin
 * and a new UUID every time it loads the extension (each install or update),
 * so origin-scoped storage such as IndexedDB starts empty again. `storage.local`
 * belongs to the extension itself and survives.
 *
 * Layout, one key per record so a session's data is read and written in parts:
 *   sr:sessions            string[]  session ids
 *   sr:s:<sessionId>       Session
 *   sr:ein:<sessionId>     number    chunks in the session's event index
 *   sr:ei:<sessionId>:<n>  string[]  event ids, at most EVENT_CHUNK per chunk
 *   sr:e:<eventId>         SessionEvent
 *   sr:ai:<sessionId>      string[]  asset ids of the session
 *   sr:am:<assetId>        AssetMeta
 *   sr:a:<assetId>         StoredAsset (the Blob as base64)
 * Index updates run under a lock shared by every extension context. Event ids
 * are appended to the last chunk only, so a flush costs the same at the end of
 * a long recording as at its start; asset metadata is listed without reading
 * any media. (Earlier builds kept one `sr:ei:<sessionId>` list and no
 * `sr:am:` keys; both are still read.)
 */

import type { Asset, AssetMeta, Session, SessionEvent } from '@/lib/session/types';

const SESSIONS = 'sr:sessions';
const sessionKey = (id: string) => `sr:s:${id}`;
const legacyEventIndexKey = (sessionId: string) => `sr:ei:${sessionId}`;
const eventChunkCountKey = (sessionId: string) => `sr:ein:${sessionId}`;
const eventChunkKey = (sessionId: string, n: number) => `sr:ei:${sessionId}:${n}`;
const eventKey = (id: string) => `sr:e:${id}`;
const assetIndexKey = (sessionId: string) => `sr:ai:${sessionId}`;
const assetKey = (id: string) => `sr:a:${id}`;
const assetMetaKey = (id: string) => `sr:am:${id}`;

/** Event ids per index chunk. */
const EVENT_CHUNK = 1000;

/** Keys read or written per storage call. */
const BATCH = 500;

type StoredAsset = Omit<Asset, 'blob'> & { data: string; type: string };

// ----------------------------------------------------------------------------
// Primitives
// ----------------------------------------------------------------------------

const local = () => chrome.storage.local;

async function read<T>(key: string): Promise<T | undefined> {
  return (await local().get(key))[key] as T | undefined;
}

async function readMany<T>(keys: string[]): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < keys.length; i += BATCH) {
    const part = keys.slice(i, i + BATCH);
    const got = await local().get(part);
    for (const k of part) if (got[k] !== undefined) out.push(got[k] as T);
  }
  return out;
}

async function writeMany(items: Record<string, unknown>): Promise<void> {
  const entries = Object.entries(items);
  for (let i = 0; i < entries.length; i += BATCH) {
    await local().set(Object.fromEntries(entries.slice(i, i + BATCH)));
  }
}

async function removeMany(keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += BATCH) await local().remove(keys.slice(i, i + BATCH));
}

let fallbackChain: Promise<unknown> = Promise.resolve();

/**
 * Run `fn` alone: index lists are read, changed and written back, and the
 * background, the recorder window and report pages all write. Web Locks span
 * all of the extension's contexts; without them, this context's own queue.
 */
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (locks?.request) return locks.request('session-recorder-storage', fn) as Promise<T>;
  const run = fallbackChain.then(fn, fn);
  fallbackChain = run.catch(() => {});
  return run;
}

/** Add ids to an index list, keeping each once. */
async function addToIndex(key: string, ids: string[]): Promise<void> {
  const current = (await read<string[]>(key)) ?? [];
  const set = new Set(current);
  const added = ids.filter((id) => !set.has(id));
  if (added.length) await local().set({ [key]: [...current, ...added] });
}

function blobToBase64(blob: Blob): Promise<string> {
  return blob.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  });
}

function base64ToBlob(data: string, type: string): Blob {
  const fromBase64 = (Uint8Array as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (fromBase64) return new Blob([fromBase64(data)], { type });
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

function toAsset(stored: StoredAsset): Asset {
  const { data, type, ...meta } = stored;
  return { ...meta, blob: base64ToBlob(data, type) };
}

// ----------------------------------------------------------------------------
// Sessions
// ----------------------------------------------------------------------------

export async function createSession(s: Session): Promise<void> {
  await locked(async () => {
    await local().set({ [sessionKey(s.id)]: s });
    await addToIndex(SESSIONS, [s.id]);
  });
}

export async function updateSession(s: Session): Promise<void> {
  await createSession(s);
}

export async function getSession(id: string): Promise<Session | undefined> {
  return read<Session>(sessionKey(id));
}

/** Apply an asynchronous suggestion without reviving deleted sessions or replacing a manual rename. */
export async function renameSessionIfUnchanged(id: string, previousName: string, name: string): Promise<Session | undefined> {
  return locked(async () => {
    const session = await read<Session>(sessionKey(id));
    if (!session || session.name !== previousName || session.status !== 'stopped') return undefined;
    const renamed = { ...session, name };
    await local().set({ [sessionKey(id)]: renamed });
    return renamed;
  });
}

/** All sessions, newest first (by `startedAt` descending). */
export async function listSessions(): Promise<Session[]> {
  const ids = (await read<string[]>(SESSIONS)) ?? [];
  const all = await readMany<Session>(ids.map(sessionKey));
  return all.sort((a, b) => b.startedAt - a.startedAt);
}

/** Delete a session and cascade-delete all of its events and assets. */
export async function deleteSession(id: string): Promise<void> {
  await locked(async () => {
    const eventIds = await eventIdsOf(id);
    const chunks = (await read<number>(eventChunkCountKey(id))) ?? 0;
    const assetIds = (await read<string[]>(assetIndexKey(id))) ?? [];
    await removeMany([
      ...eventIds.map(eventKey),
      ...assetIds.map(assetKey),
      ...assetIds.map(assetMetaKey),
      ...Array.from({ length: chunks }, (_, n) => eventChunkKey(id, n)),
      eventChunkCountKey(id),
      legacyEventIndexKey(id),
      assetIndexKey(id),
      sessionKey(id),
    ]);
    const ids = (await read<string[]>(SESSIONS)) ?? [];
    await local().set({ [SESSIONS]: ids.filter((s) => s !== id) });
  });
}

// ----------------------------------------------------------------------------
// Events
// ----------------------------------------------------------------------------

/** Persist events. Writing an existing id replaces that event. */
export async function appendEvents(events: SessionEvent[]): Promise<void> {
  if (events.length === 0) return;
  await locked(async () => {
    // An event already stored is already indexed (both happen under the lock).
    const keys = [...new Set(events.map((e) => eventKey(e.id)))];
    const existing = new Set<string>();
    for (let i = 0; i < keys.length; i += BATCH) {
      const got = await local().get(keys.slice(i, i + BATCH));
      for (const k of Object.keys(got)) existing.add(k);
    }
    await writeMany(Object.fromEntries(events.map((e) => [eventKey(e.id), e])));
    const bySession = new Map<string, Set<string>>();
    for (const e of events) {
      if (existing.has(eventKey(e.id))) continue;
      const ids = bySession.get(e.sessionId) ?? new Set<string>();
      ids.add(e.id);
      bySession.set(e.sessionId, ids);
    }
    for (const [sessionId, ids] of bySession) await appendToEventIndex(sessionId, [...ids]);
  });
}

/** Append new event ids to the session's last index chunk, opening chunks as they fill. */
async function appendToEventIndex(sessionId: string, ids: string[]): Promise<void> {
  let count = (await read<number>(eventChunkCountKey(sessionId))) ?? 0;
  let n = Math.max(0, count - 1);
  let chunk = count ? ((await read<string[]>(eventChunkKey(sessionId, n))) ?? []) : [];
  const writes: Record<string, unknown> = {};
  for (const id of ids) {
    if (chunk.length >= EVENT_CHUNK) {
      writes[eventChunkKey(sessionId, n)] = chunk;
      n++;
      chunk = [];
    }
    chunk.push(id);
  }
  writes[eventChunkKey(sessionId, n)] = chunk;
  if (n + 1 !== count) {
    count = n + 1;
    writes[eventChunkCountKey(sessionId)] = count;
  }
  await local().set(writes);
}

async function eventIdsOf(sessionId: string): Promise<string[]> {
  const count = (await read<number>(eventChunkCountKey(sessionId))) ?? 0;
  const keys = [legacyEventIndexKey(sessionId), ...Array.from({ length: count }, (_, n) => eventChunkKey(sessionId, n))];
  return (await readMany<string[]>(keys)).flat();
}

/** Events for a session, ordered by `t` ascending. */
export async function getEvents(sessionId: string): Promise<SessionEvent[]> {
  const ids = [...new Set(await eventIdsOf(sessionId))];
  const events = await readMany<SessionEvent>(ids.map(eventKey));
  return events.sort((a, b) => a.t - b.t);
}

// ----------------------------------------------------------------------------
// Assets
// ----------------------------------------------------------------------------

export async function putAsset(a: Asset): Promise<void> {
  const { blob, ...meta } = a;
  const stored: StoredAsset = { ...meta, data: await blobToBase64(blob), type: blob.type || a.mime };
  await locked(async () => {
    await local().set({ [assetKey(a.id)]: stored, [assetMetaKey(a.id)]: meta });
    await addToIndex(assetIndexKey(a.sessionId), [a.id]);
  });
}

export async function getAsset(id: string): Promise<Asset | undefined> {
  const stored = await read<StoredAsset>(assetKey(id));
  return stored ? toAsset(stored) : undefined;
}

/**
 * A session's assets. Each is read and decoded on its own, so only one base64
 * copy is held at a time next to the decoded Blobs.
 */
export async function getAssets(sessionId: string): Promise<Asset[]> {
  const ids = (await read<string[]>(assetIndexKey(sessionId))) ?? [];
  const out: Asset[] = [];
  for (const id of ids) {
    const asset = await getAsset(id);
    if (asset) out.push(asset);
  }
  return out;
}

/** Asset metadata for a session, without reading any media. */
export async function getAssetsMeta(sessionId: string): Promise<AssetMeta[]> {
  const ids = (await read<string[]>(assetIndexKey(sessionId))) ?? [];
  const got: Record<string, unknown> = {};
  for (let i = 0; i < ids.length; i += BATCH) {
    Object.assign(got, await local().get(ids.slice(i, i + BATCH).map(assetMetaKey)));
  }
  const out: AssetMeta[] = [];
  for (const id of ids) {
    const meta = got[assetMetaKey(id)] as AssetMeta | undefined;
    if (meta) {
      out.push(meta);
      continue;
    }
    // Stored by an earlier build, before metadata had its own key.
    const stored = await read<StoredAsset>(assetKey(id));
    if (stored) {
      const { data: _data, type: _type, ...rest } = stored;
      out.push(rest);
    }
  }
  return out;
}

/** Bytes used by the extension's storage, where the browser reports it. */
export async function bytesInUse(): Promise<number | undefined> {
  const get = (local() as { getBytesInUse?: (keys: null) => Promise<number> }).getBytesInUse;
  if (typeof get !== 'function') return undefined;
  try {
    return await get.call(local(), null);
  } catch {
    return undefined;
  }
}
