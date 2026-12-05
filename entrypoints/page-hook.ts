/**
 * Main-world page hook entry (browsers without chrome.debugger, i.e. Safari).
 *
 * Registered by the background only while recording (`world: 'MAIN'`,
 * `document_start`, all frames) and injected into open session tabs at start.
 * Wraps the page's built-ins (lib/capture/page-hook) and hands batches of
 * records to the isolated-world relay in `interactions.content.ts` over DOM
 * events. Records wait in a bounded queue until the relay answers, because the
 * two worlds can start in either order. The relay turns reporting off when
 * the session stops or pauses.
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

    let on = true;
    let ready = false;
    let queue: PageRecord[] = [];
    let scheduled = false;

    const flush = (): void => {
      scheduled = false;
      if (!ready || !queue.length) return;
      const batch = queue;
      queue = [];
      doc.dispatchEvent(new CustomEventCtor(PAGE_RECORDS_EVENT, { detail: stringify(batch) }));
    };

    const emit = (rec: PageRecord): void => {
      if (queue.length >= PAGE_QUEUE_CAP) queue.shift();
      queue.push(rec);
      if (ready && !scheduled) {
        scheduled = true;
        setTimeout(flush, 0);
      }
    };

    doc.addEventListener(PAGE_CONTROL_EVENT, (e) => {
      try {
        const msg = parse(String((e as CustomEvent).detail)) as { ready?: boolean; on?: boolean };
        if (msg.on === false) {
          on = false;
          queue = [];
        } else if (msg.on === true) {
          on = true;
        }
        if (msg.ready) {
          ready = true;
          flush();
        }
      } catch {
        /* not ours */
      }
    });

    installPageHook(w, emit, () => on);
    doc.dispatchEvent(new CustomEventCtor(PAGE_HELLO_EVENT));
  },
});
