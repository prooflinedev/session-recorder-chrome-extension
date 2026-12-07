import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Asset, Session, SessionEvent } from '@/lib/session/types';
import * as store from './extension';

/** chrome.storage.local in memory, with structured-clone semantics like the real one. */
function fakeStorage() {
  const data = new Map<string, unknown>();
  const keysOf = (keys: string | string[] | null | undefined) =>
    keys == null ? [...data.keys()] : Array.isArray(keys) ? keys : [keys];
  return {
    data,
    get: vi.fn(async (keys?: string | string[] | null) => {
      const out: Record<string, unknown> = {};
      for (const k of keysOf(keys)) if (data.has(k)) out[k] = structuredClone(data.get(k));
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const k of keysOf(keys)) data.delete(k);
    }),
  };
}

let local: ReturnType<typeof fakeStorage>;
beforeEach(() => {
  local = fakeStorage();
  vi.stubGlobal('chrome', { storage: { local } });
});

const session = (id: string, startedAt: number, name = id): Session =>
  ({ id, name, startedAt, status: 'stopped', tabs: [], settings: {}, initialUrl: '', counts: {}, assetBytes: 0 }) as unknown as Session;
const event = (id: string, sessionId: string, t: number, extra: object = {}): SessionEvent =>
  ({ id, sessionId, t, type: 'marker', payload: { name: id }, ...extra }) as unknown as SessionEvent;

describe('extension storage (Safari)', () => {
  it('lists sessions newest first and keeps each session once', async () => {
    await store.createSession(session('a', 1));
    await store.createSession(session('b', 2));
    await store.updateSession({ ...session('a', 1), name: 'renamed' });
    const list = await store.listSessions();
    expect(list.map((s) => s.id)).toEqual(['b', 'a']);
    expect(list[1]?.name).toBe('renamed');
  });

  it('stores events in time order and replaces an event written again', async () => {
    await store.appendEvents([event('e2', 's', 20), event('e1', 's', 10), event('x', 'other', 5)]);
    await store.appendEvents([event('e2', 's', 20, { payload: { name: 'updated' } })]);
    const events = await store.getEvents('s');
    expect(events.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect((events[1]?.payload as { name: string }).name).toBe('updated');
    expect(await store.getEvents('other')).toHaveLength(1);
  });

  it('round-trips asset bytes and lists metadata without decoding', async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    const asset = { id: 'a1', sessionId: 's', kind: 'screenshot', mime: 'image/jpeg', size: 5, blob: new Blob([bytes], { type: 'image/jpeg' }) } as Asset;
    await store.putAsset(asset);
    const back = await store.getAsset('a1');
    expect(back?.blob.type).toBe('image/jpeg');
    expect([...new Uint8Array(await back!.blob.arrayBuffer())]).toEqual([...bytes]);
    expect(await store.getAssetsMeta('s')).toEqual([{ id: 'a1', sessionId: 's', kind: 'screenshot', mime: 'image/jpeg', size: 5 }]);
    expect((await store.getAssets('s')).map((a) => a.id)).toEqual(['a1']);
  });

  it('deletes a session with all its events and assets, leaving others', async () => {
    await store.createSession(session('s', 1));
    await store.createSession(session('keep', 2));
    await store.appendEvents([event('e1', 's', 1), event('k1', 'keep', 1)]);
    await store.putAsset({ id: 'a1', sessionId: 's', kind: 'audio', mime: 'audio/webm', size: 1, blob: new Blob(['x']) } as Asset);
    await store.deleteSession('s');
    expect((await store.listSessions()).map((x) => x.id)).toEqual(['keep']);
    for (const gone of ['sr:s:s', 'sr:ein:s', 'sr:ei:s:0', 'sr:ai:s', 'sr:e:e1', 'sr:a:a1', 'sr:am:a1']) expect(local.data.has(gone)).toBe(false);
    expect(await store.getEvents('keep')).toHaveLength(1);
  });

  it('keeps every event when writes from several contexts overlap', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.appendEvents([event(`e${i}`, 's', i)])));
    expect(await store.getEvents('s')).toHaveLength(20);
  });

  it('appends event ids to the last index chunk, so a flush late in a long recording stays small', async () => {
    for (let i = 0; i < 2500; i += 50) {
      await store.appendEvents(Array.from({ length: 50 }, (_, j) => event(`e${i + j}`, 's', i + j)));
    }
    expect(local.data.get('sr:ein:s')).toBe(3);
    expect((local.data.get('sr:ei:s:0') as string[]).length).toBe(1000);
    local.set.mockClear();
    await store.appendEvents(Array.from({ length: 50 }, (_, j) => event(`late${j}`, 's', 3000 + j)));
    const indexWrites = local.set.mock.calls.flatMap(([items]) => Object.keys(items)).filter((k) => k.startsWith('sr:ei'));
    expect(indexWrites).toEqual(['sr:ei:s:2']);
    expect(await store.getEvents('s')).toHaveLength(2550);
  });

  it('still reads an event index and assets stored by an earlier build', async () => {
    local.data.set('sr:ei:s', ['old']);
    local.data.set('sr:e:old', event('old', 's', 1));
    local.data.set('sr:ai:s', ['a0']);
    local.data.set('sr:a:a0', { id: 'a0', sessionId: 's', kind: 'audio', mime: 'audio/webm', size: 1, data: 'eA==', type: 'audio/webm' });
    await store.appendEvents([event('new', 's', 2), event('old', 's', 1)]);
    expect((await store.getEvents('s')).map((e) => e.id)).toEqual(['old', 'new']);
    expect(await store.getAssetsMeta('s')).toEqual([{ id: 'a0', sessionId: 's', kind: 'audio', mime: 'audio/webm', size: 1 }]);
  });

  it('lists asset metadata without reading media', async () => {
    await store.putAsset({ id: 'a1', sessionId: 's', kind: 'audio', mime: 'audio/webm', size: 1, blob: new Blob(['x']) } as Asset);
    local.get.mockClear();
    await store.getAssetsMeta('s');
    const read = local.get.mock.calls.flatMap(([keys]) => (Array.isArray(keys) ? keys : [keys]));
    expect(read.some((k) => typeof k === 'string' && k.startsWith('sr:a:'))).toBe(false);
  });

  it('renames only a stopped session whose name is unchanged', async () => {
    await store.createSession(session('s', 1, 'Page title'));
    expect(await store.renameSessionIfUnchanged('s', 'Other', 'AI title')).toBeUndefined();
    expect((await store.renameSessionIfUnchanged('s', 'Page title', 'AI title'))?.name).toBe('AI title');
    expect(await store.renameSessionIfUnchanged('missing', 'x', 'y')).toBeUndefined();
  });

  it('survives a new extension origin: nothing is keyed by the page origin', async () => {
    await store.createSession(session('s', 1));
    // A fresh load of the extension (new safari-web-extension://UUID) sees the same storage.
    const keys = [...local.data.keys()];
    expect(keys.every((k) => k.startsWith('sr:'))).toBe(true);
    expect((await store.listSessions()).map((x) => x.id)).toEqual(['s']);
  });
});
