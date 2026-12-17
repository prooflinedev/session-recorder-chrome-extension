/**
 * One-time move of recordings from IndexedDB to the extension's storage
 * (Safari). Earlier Safari builds kept recordings in IndexedDB, which Safari
 * ties to an origin it replaces every time it loads the extension; whatever
 * the current origin still holds is copied over, then the database is deleted.
 */

import * as extension from './extension';
import * as idb from './idb';

export async function migrateIndexedDbToExtensionStorage(): Promise<number> {
  if (typeof indexedDB === 'undefined') return 0;
  // Don't create an empty database just to look: open only an existing one.
  const databases = await indexedDB.databases?.().catch(() => undefined);
  if (databases && !databases.some((d) => d.name === idb.DB_NAME)) return 0;
  // A failed read must not look like an empty database: that would delete
  // recordings that were never copied. Leave everything for the next start.
  const sessions = await idb.listSessions();
  for (const session of sessions) {
    if (await extension.getSession(session.id)) continue; // already moved
    const [events, assets] = await Promise.all([idb.getEvents(session.id), idb.getAssets(session.id)]);
    for (const asset of assets) await extension.putAsset(asset);
    for (let i = 0; i < events.length; i += 200) await extension.appendEvents(events.slice(i, i + 200));
    // The session last, so a session that is listed has all its data.
    await extension.createSession(session);
  }
  await idb.closeDatabase();
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(idb.DB_NAME);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
  return sessions.length;
}
