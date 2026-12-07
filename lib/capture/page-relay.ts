/**
 * Isolated-world side of the main-world page hook: answers the hook's hello,
 * forwards its record batches to the background in messages small enough for
 * every browser's message size limit, and tells the hook to stop reporting when
 * capture stops. Runs in `interactions.content.ts`; inert where no hook runs
 * (Chrome, which uses chrome.debugger).
 */

import {
  PAGE_CONTROL_EVENT,
  PAGE_HELLO_EVENT,
  PAGE_RECORDS_EVENT,
  type PageRecord,
} from './page-protocol';

/** Largest message sent to the background (Safari rejects 64 MB, allows 32 MB). */
export const RELAY_MESSAGE_CAP_CHARS = 8 * 1024 * 1024;

/** Split records into batches whose JSON stays under `cap` characters. */
export function chunkRecords(records: PageRecord[], cap = RELAY_MESSAGE_CAP_CHARS): PageRecord[][] {
  const out: PageRecord[][] = [];
  let batch: PageRecord[] = [];
  let size = 0;
  for (const r of records) {
    const n = JSON.stringify(r).length;
    if (batch.length && size + n > cap) {
      out.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(r);
    size += n;
  }
  if (batch.length) out.push(batch);
  return out;
}

export interface PageRelay {
  /** Turn the hook's reporting on or off (session active, paused, stopped). */
  setOn(on: boolean): void;
}

export function startPageRelay(doc: Document, forward: (records: PageRecord[]) => void): PageRelay {
  // Whether this frame's tab is being recorded; unknown until the content
  // script hears from the background.
  let on: boolean | undefined;
  const control = (msg: { ready?: boolean; on?: boolean }): void => {
    doc.dispatchEvent(new CustomEvent(PAGE_CONTROL_EVENT, { detail: JSON.stringify(msg) }));
  };
  const hello = (): void => control(on === undefined ? { ready: true } : { ready: true, on });
  doc.addEventListener(PAGE_RECORDS_EVENT, (e) => {
    let records: PageRecord[];
    try {
      records = JSON.parse(String((e as CustomEvent).detail)) as PageRecord[];
    } catch {
      return;
    }
    if (!Array.isArray(records) || !records.length) return;
    for (const batch of chunkRecords(records)) forward(batch);
  });
  // The hook may already be waiting (it ran first), or start later and say hello.
  doc.addEventListener(PAGE_HELLO_EVENT, hello);
  hello();
  return {
    setOn: (next) => {
      on = next;
      control({ on: next });
    },
  };
}
