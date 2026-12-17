/**
 * Main-world page hook entry (browsers without chrome.debugger, i.e. Safari).
 *
 * Registered by the background only while recording (`world: 'MAIN'`,
 * `document_start`, all frames) and injected into open session tabs at start.
 * Wraps the page's built-ins (lib/capture/page-hook) and hands batches of
 * records to the isolated-world relay in `interactions.content.ts` over DOM
 * events. The hook is registered for every page while recording, but only
 * session tabs report: until the relay says whether this tab is being recorded,
 * records wait in a bounded queue (the two worlds start in either order, and
 * early requests matter); if it isn't, or no answer comes, the hook goes quiet
 * and reads no more bodies.
 */

import { defineUnlistedScript } from 'wxt/utils/define-unlisted-script';

import { installPageHook } from '@/lib/capture/page-hook';
import {
  PAGE_CONTROL_EVENT,
  PAGE_HELLO_EVENT,
  PAGE_QUEUE_CAP,
  PAGE_RECORDS_EVENT,
  type PageRecord,
} from '@/lib/capture/page-protocol';

export default defineUnlistedScript({
  // Chrome uses chrome.debugger; only browsers without it ship the hook.
  include: ['safari'],
  main() {
    const w = window as Window & typeof globalThis & { __srPageHook?: boolean };
    // Safari may inject the same script twice; registration plus start-time
    // injection can also overlap.
    if (w.__srPageHook) return;
    w.__srPageHook = true;

    const doc = document;
    const CustomEventCtor = w.CustomEvent;
    const stringify = w.JSON.stringify.bind(w.JSON);
    const parse = w.JSON.parse.bind(w.JSON);

    // undefined: not told yet (collect and queue); true: report; false: quiet.
    let on: boolean | undefined;
    let ready = false;
    let queue: PageRecord[] = [];
    let scheduled = false;
    const UNDECIDED_MS = 10_000;
    setTimeout(() => {
      if (on === undefined) {
        on = false;
        queue = [];
      }
    }, UNDECIDED_MS);

    const flush = (): void => {
      scheduled = false;
      if (!ready || on !== true || !queue.length) return;
      const batch = queue;
      queue = [];
      doc.dispatchEvent(new CustomEventCtor(PAGE_RECORDS_EVENT, { detail: stringify(batch) }));
    };

    const emit = (rec: PageRecord): void => {
      if (queue.length >= PAGE_QUEUE_CAP) queue.shift();
      queue.push(rec);
      if (ready && on === true && !scheduled) {
        scheduled = true;
        setTimeout(flush, 0);
      }
    };

    doc.addEventListener(PAGE_CONTROL_EVENT, (e) => {
      try {
        const msg = parse(String((e as CustomEvent).detail)) as { ready?: boolean; on?: boolean };
        if (msg.ready) ready = true;
        if (msg.on === false) {
          on = false;
          queue = [];
        } else if (msg.on === true) {
          on = true;
        }
        flush();
      } catch {
        /* not ours */
      }
    });

    installPageHook(w, emit, () => on !== false);
    doc.dispatchEvent(new CustomEventCtor(PAGE_HELLO_EVENT));
  },
});
