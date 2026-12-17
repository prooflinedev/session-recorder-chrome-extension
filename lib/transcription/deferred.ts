/**
 * The sessions whose managed transcription waits for Proofline, kept in
 * `storage.local` so the retry alarm survives the service worker.
 *
 * Every read-modify-write runs on one promise chain, so an add from a failing
 * segment can't be lost to a concurrent removal. A session leaves the list only
 * after a check, made on that chain, finds no segment of it still waiting: a
 * service worker stopped mid-retry leaves the list as it was.
 */

type Area = Pick<chrome.storage.StorageArea, 'get' | 'set'>;

export interface DeferredList {
  add(sessionId: string): Promise<void>;
  read(): Promise<string[]>;
  /** Drop `sessionId` if `stillWaiting()` (run on the chain) says nothing waits. */
  settle(sessionId: string, stillWaiting: () => Promise<boolean>): Promise<void>;
}

export function createDeferredList(area: Area, key: string): DeferredList {
  let chain: Promise<unknown> = Promise.resolve();
  const run = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task, task);
    chain = next.catch(() => {});
    return next;
  };
  const load = async (): Promise<string[]> => {
    const got = await area.get(key);
    const ids = got[key];
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  };

  return {
    add: (sessionId) =>
      run(async () => {
        const ids = await load();
        if (!ids.includes(sessionId)) await area.set({ [key]: [...ids, sessionId] });
      }),
    read: () => run(load),
    settle: (sessionId, stillWaiting) =>
      run(async () => {
        if (await stillWaiting()) return;
        const ids = await load();
        if (ids.includes(sessionId)) await area.set({ [key]: ids.filter((id) => id !== sessionId) });
      }),
  };
}
