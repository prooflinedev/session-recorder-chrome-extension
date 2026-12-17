import { describe, expect, it, vi } from 'vitest';
import { createDeferredList } from './deferred';

/** storage.local in memory; each call resolves after a macrotask, like the real one. */
function fakeArea() {
  const data: Record<string, unknown> = {};
  const later = <T>(value: () => T) => new Promise<T>((r) => setTimeout(() => r(value()), 0));
  return {
    data,
    get: vi.fn((key: string) => later(() => (key in data ? { [key]: structuredClone(data[key]) } : {}))),
    set: vi.fn((items: Record<string, unknown>) => later(() => void Object.assign(data, structuredClone(items)))),
  };
}

describe('deferred transcription list', () => {
  it('keeps every session added concurrently', async () => {
    const area = fakeArea();
    const list = createDeferredList(area as never, 'k');
    await Promise.all([list.add('a'), list.add('b'), list.add('a'), list.add('c')]);
    expect(await list.read()).toEqual(['a', 'b', 'c']);
  });

  it('does not lose a session added while a retry settles another', async () => {
    const area = fakeArea();
    const list = createDeferredList(area as never, 'k');
    await list.add('a');
    const settling = list.settle('a', async () => false);
    const adding = list.add('b');
    await Promise.all([settling, adding]);
    expect(await list.read()).toEqual(['b']);
  });

  it('keeps a session while any of its segments still waits', async () => {
    const area = fakeArea();
    const list = createDeferredList(area as never, 'k');
    await list.add('a');
    await list.settle('a', async () => true);
    expect(await list.read()).toEqual(['a']);
    await list.settle('a', async () => {
      throw new Error('storage gone');
    }).catch(() => {});
    expect(await list.read()).toEqual(['a']);
  });
});
