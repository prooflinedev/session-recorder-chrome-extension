import { afterEach, describe, expect, it, vi } from 'vitest';
import * as idb from './idb';
import { migrateIndexedDbToExtensionStorage } from './migrate';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('migrateIndexedDbToExtensionStorage', () => {
  it('keeps the IndexedDB database when its sessions cannot be read', async () => {
    const deleteDatabase = vi.fn();
    vi.stubGlobal('indexedDB', {
      databases: async () => [{ name: idb.DB_NAME, version: 1 }],
      deleteDatabase,
    });
    vi.spyOn(idb, 'listSessions').mockRejectedValue(new Error('Connection to Indexed Database server lost'));
    await expect(migrateIndexedDbToExtensionStorage()).rejects.toThrow(/server lost/);
    expect(deleteDatabase).not.toHaveBeenCalled();
  });

  it('does nothing when there is no legacy database', async () => {
    const deleteDatabase = vi.fn();
    vi.stubGlobal('indexedDB', { databases: async () => [], deleteDatabase });
    await expect(migrateIndexedDbToExtensionStorage()).resolves.toBe(0);
    expect(deleteDatabase).not.toHaveBeenCalled();
  });
});
