/**
 * Interaction capture content script (ISOLATED world, all frames).
 *
 * Dormant by default. On activation it attaches capture-phase DOM listeners and
 * forwards user interactions (click / input / scroll / key) to the background as
 * `capture/event` messages. Navigation and SPA routing are captured in the
 * background via chrome.webNavigation, NOT here. All posts are fire-and-forget;
 * this script never throws into page code.
 */

import { defineContentScript } from 'wxt/utils/define-content-script';

import { buildDescriptor, bestSelector, isSensitiveInput } from '@/lib/dom/descriptor';
import { isAnnotationOverlay } from '@/lib/dom/overlay';
import { onContentMessage, sendMessage } from '@/lib/messaging';
import type {
  ElementDescriptor,
  EventPayloadMap,
  EventType,
  Point,
  RawEvent,
} from '@/lib/session/types';

/** Redaction marker for sensitive input values (mirrors REDACTED in lib/capture/redaction). */
const REDACTED = '«redacted»';

/** Per-element input debounce window. */
const INPUT_DEBOUNCE_MS = 800;
/** Scroll-run idle window before a coalesced scroll event is recorded. */
const SCROLL_IDLE_MS = 300;
/** Idle window after the last selectionchange before a text-select is recorded. */
const SELECTION_DEBOUNCE_MS = 500;
/** Max captured selection text length (chars, after whitespace normalization). */
const SELECTION_TEXT_CAP = 500;

/** Keyboard keys that are never a chord "letter" on their own. */
const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta', 'OS']);
/** Bare keys always worth recording (even without a modifier chord). */
const NAMED_KEYS = new Set(['Enter', 'Escape', 'Tab']);

/**
 * A checkbox or radio as it was when it changed. Read then, not at flush: a
 * second click on the box flips `checked` before its click handler flushes the
 * first change, and a page may remove the box (a finished to-do) before the
 * debounce ends, after which its label[for] no longer resolves.
 */
interface CheckableSnapshot {
  checked: boolean;
  descriptor: ElementDescriptor;
}

/** A field change waiting out its debounce. */
interface PendingInput {
  timer: ReturnType<typeof setTimeout>;
  checkable?: CheckableSnapshot;
}

interface ScrollRun {
  from: Point;
  to: Point;
  container: string;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  runAt: 'document_start',
  matchAboutBlank: true,
  main() {
    // Guard against double-injection (manifest load + record-start injection).
    const w = window as unknown as { __srInteractions?: boolean };
    if (w.__srInteractions) return;
    w.__srInteractions = true;

    let active = false;
    // Annotation owns input while the markup editor (`annotating`) or the
    // comment overlay (`pointing`) is open: no page event is captured and no
    // capture timer starts, so nothing fires after the annotation closes.
    let annotating = false;
    let pointing = false;
    const suspended = (): boolean => annotating || pointing;

    // Pending per-element input debounce timers.
    const inputTimers = new Map<Element, PendingInput>();
    // Fields whose value a flush already posted, with no input event since.
    let flushedInputs = new WeakSet<Element>();
    // Active scroll runs keyed by their scroll target (document or element).
    const scrollRuns = new Map<EventTarget, ScrollRun>();

    // -- posting -------------------------------------------------------------

    async function safeSend(event: RawEvent): Promise<void> {
      try {
        await sendMessage({ kind: 'capture/event', event });
      } catch {
        /* background asleep / context gone — drop it */
      }
    }

    function post<T extends EventType>(type: T, payload: EventPayloadMap[T]): void {
      if (suspended()) return;
      const event: RawEvent<T> = { type, at: Date.now(), payload };
      void safeSend(event);
    }

    // -- helpers -------------------------------------------------------------

    function modifiersOf(e: MouseEvent | KeyboardEvent): string[] {
      const m: string[] = [];
      if (e.ctrlKey) m.push('ctrl');
      if (e.shiftKey) m.push('shift');
      if (e.altKey) m.push('alt');
      if (e.metaKey) m.push('meta');
      return m;
    }

    function keyString(e: KeyboardEvent): string {
      const parts: string[] = [];
      if (e.ctrlKey) parts.push('Ctrl');
      if (e.altKey) parts.push('Alt');
      if (e.shiftKey) parts.push('Shift');
      if (e.metaKey) parts.push('Meta');
      parts.push(e.key.length === 1 ? e.key.toUpperCase() : e.key);
      return parts.join('+');
    }

    function readValue(el: Element): string {
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement
      ) {
        return el.value;
      }
      if (el instanceof HTMLElement && el.isContentEditable) {
        return el.textContent ?? '';
      }
      return '';
    }

    function inputTypeOf(el: Element): string | undefined {
      if (el instanceof HTMLInputElement) return el.type;
      if (el instanceof HTMLTextAreaElement) return 'textarea';
      if (el instanceof HTMLSelectElement) return 'select';
      return undefined;
    }

    function scrollInfoOf(target: EventTarget): { container: string; pos: Point } {
      if (
        target instanceof Element &&
        target !== document.documentElement &&
        target !== document.body
      ) {
        return {
          container: bestSelector(target),
          pos: { x: target.scrollLeft, y: target.scrollTop },
        };
      }
      return { container: 'window', pos: { x: window.scrollX, y: window.scrollY } };
    }

    /** A checkbox or radio button, whose `value` does not change when toggled. */
    function isCheckable(el: Element): el is HTMLInputElement {
      return (
        el instanceof HTMLInputElement &&
        (el.type === 'checkbox' || el.type === 'radio')
      );
    }

    function postInput(el: Element, checkable: CheckableSnapshot | undefined): void {
      inputTimers.delete(el);
      const sensitive = isSensitiveInput(el);
      post('input', {
        descriptor: checkable?.descriptor ?? buildDescriptor(el),
        value: sensitive ? REDACTED : readValue(el),
        redacted: sensitive,
        inputType: inputTypeOf(el),
        ...(!sensitive && checkable ? { checked: checkable.checked } : {}),
      });
    }

    // The click or key being captured may submit the field, and apps often
    // clear it in their own handler, which runs after these capture-phase
    // listeners but before the debounce would fire. Record the value now.
    function flushPendingInputs(): void {
      for (const [el, pending] of inputTimers) {
        clearTimeout(pending.timer);
        postInput(el, pending.checkable);
        flushedInputs.add(el);
      }
    }

    // -- capture handlers ----------------------------------------------------

    const onClick = (e: MouseEvent): void => {
      if (suspended()) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      // Clicks land on the annotation overlay (retargeted to its host) while the
      // user is drawing — those are recorder chrome, not page interactions.
      if (isAnnotationOverlay(target)) return;
      flushPendingInputs();
      post('click', {
        descriptor: buildDescriptor(target),
        modifiers: modifiersOf(e),
        button: e.button,
      });
    };

    const onInput = (e: Event): void => {
      if (suspended()) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (isAnnotationOverlay(target)) return;
      const el = target;
      // Leaving a field (Tab, click elsewhere) flushes it and then fires
      // `change` with the same value; that value is already recorded.
      if (e.type === 'change' && flushedInputs.has(el)) {
        flushedInputs.delete(el);
        return;
      }
      flushedInputs.delete(el);
      const existing = inputTimers.get(el);
      if (existing) clearTimeout(existing.timer);
      const checkable = isCheckable(el)
        ? { checked: el.checked, descriptor: buildDescriptor(el) }
        : undefined;
      const timer = setTimeout(() => postInput(el, checkable), INPUT_DEBOUNCE_MS);
      inputTimers.set(el, { timer, checkable });
    };

    function postScroll(run: ScrollRun): void {
      post('scroll', { from: run.from, to: run.to, container: run.container });
    }

    const onScroll = (e: Event): void => {
      if (suspended()) return;
      const target: EventTarget = e.target ?? document;
      const { container, pos } = scrollInfoOf(target);
      let run = scrollRuns.get(target);
      if (!run) {
        run = { from: pos, to: pos, container, timer: undefined };
        scrollRuns.set(target, run);
      } else {
        run.to = pos;
      }
      if (run.timer) clearTimeout(run.timer);
      const captured = run;
      run.timer = setTimeout(() => {
        scrollRuns.delete(target);
        postScroll(captured);
      }, SCROLL_IDLE_MS);
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      if (suspended() || MODIFIER_KEYS.has(e.key)) return;
      if (isAnnotationOverlay(e.target)) return; // typing an annotation label
      const chord = e.ctrlKey || e.metaKey || e.altKey;
      if (!chord && !NAMED_KEYS.has(e.key)) return;
      flushPendingInputs();
      const focused = document.activeElement;
      post('key', {
        key: keyString(e),
        modifiers: modifiersOf(e),
        descriptor:
          focused instanceof Element ? buildDescriptor(focused) : undefined,
      });
    };

    // -- drag and drop -------------------------------------------------------

    // The element being dragged, read when the drag began: a drop handler may
    // move it or change its text before `dragend`.
    let dragSource: ElementDescriptor | null = null;

    const onDragStart = (e: DragEvent): void => {
      dragSource = null;
      if (suspended()) return;
      // Dragging selected text targets the text node.
      const target = e.target instanceof Text ? e.target.parentElement : e.target;
      if (!(target instanceof Element) || isAnnotationOverlay(target)) return;
      flushPendingInputs();
      dragSource = buildDescriptor(target);
    };

    // Post on the drop, not on `dragend`: a board that re-renders on drop
    // removes the dragged element, and its `dragend` never reaches the document.
    const onDrop = (e: DragEvent): void => {
      if (!dragSource || !(e.target instanceof Element)) return;
      post('drag', {
        source: dragSource,
        target: buildDescriptor(e.target),
        dropped: true,
      });
      dragSource = null;
    };

    const onDragEnd = (e: DragEvent): void => {
      if (!dragSource) return;
      post('drag', {
        source: dragSource,
        dropped: e.dataTransfer != null && e.dataTransfer.dropEffect !== 'none',
      });
      dragSource = null;
    };

    // -- hover (dwell over a meaningful element) -----------------------------

    // 0 disables hover capture; set from the activation message.
    let hoverDwellMs = 0;
    let hoverTimer: ReturnType<typeof setTimeout> | null = null;
    let lastHoverEl: Element | null = null;

    const INTERACTIVE =
      'a, button, input, select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="checkbox"], [role="switch"], [tabindex], [contenteditable]';

    /** The closest interactive element under the pointer, or null (skip). */
    function meaningfulTarget(t: EventTarget | null): Element | null {
      if (!(t instanceof Element) || isAnnotationOverlay(t)) return null;
      return t.closest(INTERACTIVE);
    }

    function cancelHover(): void {
      if (hoverTimer) clearTimeout(hoverTimer);
      hoverTimer = null;
    }

    const onMouseMove = (e: MouseEvent): void => {
      if (hoverDwellMs <= 0 || suspended()) return;
      if (hoverTimer) clearTimeout(hoverTimer);
      const target = e.target;
      hoverTimer = setTimeout(() => {
        hoverTimer = null;
        const el = meaningfulTarget(target);
        // Only emit for a NEW interactive element the pointer rested on.
        if (!el || el === lastHoverEl) return;
        lastHoverEl = el;
        post('hover', {
          descriptor: buildDescriptor(el),
          dwellMs: hoverDwellMs,
        });
      }, hoverDwellMs);
    };

    // The pointer left the page (to the side panel, toolbar or another window)
    // before it settled: passing over an element on the way out is not a hover.
    const onMouseOut = (e: MouseEvent): void => {
      if (e.relatedTarget === null) cancelHover();
    };

    // -- text selection (debounced selectionchange) ---------------------------

    let selectionTimer: ReturnType<typeof setTimeout> | null = null;
    // Last captured selection text; null = nothing captured, which gates the
    // single `cleared` event (deselecting without a prior capture emits nothing).
    let lastSelectionText: string | null = null;

    /** The element anchoring the current selection (text node -> parent). */
    function selectionElement(sel: Selection): Element | null {
      const node =
        sel.rangeCount > 0
          ? sel.getRangeAt(0).commonAncestorContainer
          : sel.anchorNode;
      if (!node) return null;
      return node instanceof Element ? node : node.parentElement;
    }

    const onSelectionChange = (): void => {
      if (suspended()) return;
      if (selectionTimer) clearTimeout(selectionTimer);
      // Debounce: selectionchange fires continuously during a drag; only the
      // settled selection is worth an event.
      selectionTimer = setTimeout(() => {
        selectionTimer = null;
        const sel = document.getSelection();
        const text = (sel?.toString() ?? '').replace(/\s+/g, ' ').trim();
        if (text.length === 0) {
          if (lastSelectionText != null) {
            lastSelectionText = null;
            post('text-select', { cleared: true });
          }
          return;
        }
        // Caret moves inside the same selection re-fire selectionchange.
        if (text === lastSelectionText) return;
        const el = selectionElement(sel as Selection);
        if (!el || isAnnotationOverlay(el)) return;
        // Never capture selections in sensitive fields or opted-out regions.
        const field = el.closest('input, textarea');
        if (field && isSensitiveInput(field)) return;
        if (el.closest('[data-sr-redact]')) return;
        lastSelectionText = text;
        const capped = text.slice(0, SELECTION_TEXT_CAP);
        post('text-select', {
          text: capped,
          ...(text.length > SELECTION_TEXT_CAP ? { truncated: true } : {}),
          descriptor: buildDescriptor(el),
          cleared: false,
        });
      }, SELECTION_DEBOUNCE_MS);
    };

    // -- attach / detach -----------------------------------------------------

    function attach(): void {
      document.addEventListener('click', onClick, true);
      document.addEventListener('input', onInput, true);
      document.addEventListener('change', onInput, true);
      document.addEventListener('scroll', onScroll, true);
      document.addEventListener('keydown', onKeyDown, true);
      document.addEventListener('dragstart', onDragStart, true);
      document.addEventListener('drop', onDrop, true);
      document.addEventListener('dragend', onDragEnd, true);
      document.addEventListener('mousemove', onMouseMove, true);
      document.addEventListener('mouseout', onMouseOut, true);
      window.addEventListener('blur', cancelHover);
      // selectionchange only fires on the document; no capture flag needed.
      document.addEventListener('selectionchange', onSelectionChange);
    }

    function detach(): void {
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('change', onInput, true);
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('dragstart', onDragStart, true);
      document.removeEventListener('drop', onDrop, true);
      document.removeEventListener('dragend', onDragEnd, true);
      document.removeEventListener('mousemove', onMouseMove, true);
      document.removeEventListener('mouseout', onMouseOut, true);
      window.removeEventListener('blur', cancelHover);
      document.removeEventListener('selectionchange', onSelectionChange);
      if (selectionTimer) clearTimeout(selectionTimer);
      selectionTimer = null;
      lastSelectionText = null;
      for (const pending of inputTimers.values()) clearTimeout(pending.timer);
      inputTimers.clear();
      flushedInputs = new WeakSet();
      for (const run of scrollRuns.values()) {
        if (run.timer) clearTimeout(run.timer);
      }
      scrollRuns.clear();
      cancelHover();
      lastHoverEl = null;
      dragSource = null;
    }

    /**
     * Hand input to or back from annotation. Entering records the page activity
     * the user completed before it (pending typing and scroll runs) and drops
     * unsettled hovers and selections. Leaving starts hover tracking afresh with
     * the configured dwell.
     */
    function setSuspended(nextAnnotating: boolean, nextPointing: boolean): void {
      const was = suspended();
      const next = nextAnnotating || nextPointing;
      if (!was && next) {
        flushPendingInputs();
        for (const run of scrollRuns.values()) {
          if (run.timer) clearTimeout(run.timer);
          postScroll(run);
        }
        scrollRuns.clear();
        cancelHover();
        if (selectionTimer) clearTimeout(selectionTimer);
        selectionTimer = null;
      }
      if (was && !next) lastHoverEl = null;
      annotating = nextAnnotating;
      pointing = nextPointing;
    }

    function setActive(next: boolean, dwell?: number): void {
      if (typeof dwell === 'number') hoverDwellMs = dwell;
      // Resuming active capture also lifts any annotation pause. The background
      // sends setActive(true) after an annotation exits (rather than
      // content/annotate{on:false}, which would race the next editor).
      if (next) setSuspended(false, pointing);
      if (next === active) return;
      active = next;
      if (active) attach();
      else detach();
    }

    // -- lifecycle -----------------------------------------------------------

    onContentMessage((msg) => {
      if (msg.kind === 'content/point-annotate') {
        setSuspended(annotating, msg.on);
      } else if (msg.kind === 'content/setActive') {
        if (!msg.active) setSuspended(annotating, false);
        setActive(msg.active, msg.hoverDwellMs);
      } else if (msg.kind === 'content/annotate') {
        setSuspended(msg.on, pointing);
      }
    });

    void (async () => {
      try {
        const reply = await sendMessage({ kind: 'content/hello' });
        setActive(reply.active);
        setSuspended(reply.annotating, reply.pointing);
      } catch {
        /* background not ready — stays dormant until a setActive arrives */
      }
    })();
  },
});
