import { defineContentScript } from 'wxt/utils/define-content-script';
import { trackFocus } from '@/lib/dom/suggestions';
import { Pulls } from '@/lib/privacy/pulls';
import { clearRegionCache, collectRegions, maskedParts, selectionOf, ViewTransition, whenFieldsChange, type Selection } from '@/lib/privacy/regions';
import { watchWarnings } from '@/lib/privacy/warnings';
import { onContentMessage, sendMessage } from '@/lib/messaging';
import { newId } from '@/lib/util/ids';

/** Notes about the page are kept this long. The recorder asks far more often. */
const KEEP_NOTES_MS = 2000;

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  runAt: 'document_start',
  main() {
    const scope = globalThis as typeof globalThis & {
      __prooflineVisualPrivacy?: boolean;
      /** For the script that records text, see `maskedByHand`. */
      __prooflineMasked?: () => Element[];
    };
    if (scope.__prooflineVisualPrivacy || window !== window.top) return;
    scope.__prooflineVisualPrivacy = true;
    const documentKey = newId();
    let revision = 0;
    const selections: Selection[] = [];
    scope.__prooflineMasked = () => selections.flatMap(maskedParts);
    const pulls = new Pulls();
    let picker: AbortController | undefined;

    trackFocus(document);
    watchWarnings(document);
    window.addEventListener('pagehide', () => clearRegionCache(document));
    onContentMessage(msg => {
      if (msg.kind !== 'content/setActive' || msg.active) return;
      clearRegionCache(document);
      pulls.unwatch();
      last = undefined;
      notes = [];
    });

    function pick(rectangle: boolean) {
      picker?.abort();
      picker = new AbortController();
      const controller = picker;
      const options = { capture: true, signal: controller.signal };
      let start: { x: number; y: number; element: Element } | undefined;
      let outline: HTMLDivElement | undefined;
      controller.signal.addEventListener('abort', () => outline?.remove());
      document.addEventListener(
        'keydown',
        (e) => {
          if (e.key === 'Escape') cancelPick();
        },
        options,
      );
      document.addEventListener(
        'pointerdown',
        (e) => {
          if (!(e.target instanceof Element)) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          start = { x: e.clientX, y: e.clientY, element: e.target };
          if (rectangle) {
            outline = document.createElement('div');
            outline.style.cssText =
              'position:fixed;pointer-events:none;background:#0008;border:1px solid white;z-index:2147483647';
            document.documentElement.append(outline);
          }
        },
        options,
      );
      document.addEventListener(
        'pointermove',
        (e) => {
          if (!outline || !start) return;
          Object.assign(outline.style, {
            left: Math.min(start.x, e.clientX) + 'px',
            top: Math.min(start.y, e.clientY) + 'px',
            width: Math.abs(start.x - e.clientX) + 'px',
            height: Math.abs(start.y - e.clientY) + 'px',
          });
        },
        options,
      );
      document.addEventListener(
        'pointerup',
        (e) => {
          if (!start) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          // It is not something the user drew over.
          outline?.remove();
          let element = start.element;
          let drawn: DOMRect | undefined;
          if (
            rectangle &&
            Math.abs(start.x - e.clientX) > 2 &&
            Math.abs(start.y - e.clientY) > 2
          ) {
            drawn = new DOMRect(
              Math.min(e.clientX, start.x),
              Math.min(e.clientY, start.y),
              Math.abs(e.clientX - start.x),
              Math.abs(e.clientY - start.y),
            );
            let rect = element.getBoundingClientRect();
            while (
              (rect.left > drawn.left ||
                rect.top > drawn.top ||
                rect.right < drawn.right ||
                rect.bottom < drawn.bottom) &&
              element.parentElement
            ) {
              element = element.parentElement;
              rect = element.getBoundingClientRect();
            }
          }
          let selection: Selection;
          try {
            selection = selectionOf(document, element, drawn);
          } catch {
            selection = selectionOf(document, element); // never lose a mask: cover all of it
          } finally {
            controller.abort();
          }
          selections.push(selection);
          revision++;
          untied = true;
          void tieToPage();
          document.addEventListener(
            'click',
            (ev) => {
              ev.preventDefault();
              ev.stopImmediatePropagation();
            },
            { capture: true, once: true },
          );
        },
        options,
      );
    }

    /** Whether a choice was in progress. */
    function cancelPick(): boolean {
      if (!picker || picker.signal.aborted) return false;
      picker.abort();
      return true;
    }

    /** The masks are not yet tied to this page, so the next page would not be protected. */
    let untied = false;
    async function tieToPage() {
      const reply = await sendMessage({ kind: 'privacy/masked', documentKey }).catch(() => undefined);
      if (reply?.ok) untied = false;
    }

    /** When the page was last measured. */
    let measuredAt = 0;
    // Measures private regions only. The extension takes the tab picture itself
    // and covers these areas before the picture is stored.
    function regions(quick = false, frame?: number) {
      if (picker && !picker.signal.aborted) throw Error('Mask selection in progress');
      if (untied) {
        void tieToPage();
        throw Error('Masks are being saved');
      }
      pulls.watch(window);
      const report = collectRegions(document, selections, pulls, quick);
      // Never twice the same time: the recorder asks for what was noted after its last answer.
      measuredAt = Math.max(report.at!, measuredAt + 0.001);
      return { ...report, at: measuredAt, frame, documentKey, revision };
    }

    /** The last answer. There is none while nothing is recorded. */
    let last: ReturnType<typeof regions> | undefined;
    let notes: ReturnType<typeof regions>[] = [];
    /** Measures the page at a moment that decides what pictures can show, for the next answer. */
    function note() {
      if (!last) return;
      try {
        const now = regions(true);
        notes = [...notes.filter((report) => report.at! > now.at! - KEEP_NOTES_MS), now];
      } catch {
        // The next answer says why.
      }
    }
    whenFieldsChange(document, note);
    // Chrome shows a scrolled page before the page's scripts know about it. A script that moves something along
    // with the page, or removes what has left the screen, is therefore late: this notes where it was before.
    window.addEventListener('scroll', () => {
      if (last?.areas.length) note();
    }, { capture: true, passive: true });

    chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
      if (msg?.kind === 'privacy/identity') {
        reply({ documentKey });
        return;
      }
      if (msg?.kind === 'privacy/pick') {
        revision++;
        pick(msg.rectangle);
        reply({ ok: true });
        return;
      }
      if (msg?.kind === 'privacy/cancel') {
        reply({ cancelled: cancelPick() });
        return;
      }
      if (msg?.kind === 'privacy/clear') {
        picker?.abort();
        selections.length = 0;
        untied = false;
        revision++;
        reply({ ok: true });
        return;
      }
      if (msg?.kind !== 'privacy/regions') return;
      // Measured while the page draws: this is what Chrome shows next. However long its scripts are busy
      // before that, Chrome goes on showing what was drawn last. A hidden page draws nothing.
      let frame: number | undefined;
      const answer = (began?: DOMHighResTimeStamp) => {
        if (frame) cancelAnimationFrame(frame);
        document.removeEventListener('visibilitychange', hidden);
        const start = performance.now();
        try {
          last = regions(msg.quick, began === undefined ? undefined : Date.now() - (start - began));
          reply({
            report: last,
            notes: msg.since === undefined ? undefined : notes.filter((report) => report.at! > msg.since),
            took: performance.now() - start,
          });
        } catch (error) {
          // A view transition is over in a moment. Anything else hides the page at once.
          reply({ refused: !(error instanceof ViewTransition) });
        }
      };
      const hidden = () => answer();
      if (document.hidden) return answer();
      document.addEventListener('visibilitychange', hidden);
      frame = requestAnimationFrame(answer);
      return true;
    });
  },
});
