/**
 * Scoped interactive & validation DOM snapshotter for keyframes.
 *
 * Runs inside the ISOLATED-world content script (`frameId: 0`) to summarize
 * what an agent or developer actually needs at a keyframe:
 *   1. The topmost active `<dialog>` / `[role="dialog"]` / `[aria-modal="true"]`
 *   2. Visible `[role="alert"]`, `[aria-live="assertive"]`, and `[aria-invalid="true"]`
 *      validation messages
 *   3. Up to 60 visible interactive controls (scoped inside the active modal
 *      first so background page chrome never crowds out modal fields)
 *
 * Strictly enforces `[data-sr-redact]`, `isAnnotationOverlay`, and
 * `isSensitiveInput` so secrets and opted-out regions never leak into exports.
 */

import {
  bestSelector,
  buildDescriptor,
  extractRedactedText,
  isRedactedOrOverlay,
  isSensitiveInput,
  nearestHeading,
} from '@/lib/dom/descriptor';
import type {
  KeyframeAlertSummary,
  KeyframeControlSummary,
  KeyframeDomSnapshot,
} from '@/lib/session/types';

export const MAX_KEYFRAME_ALERTS = 15;
export const MAX_KEYFRAME_CONTROLS = 60;
export const MAX_CONTROL_OPTIONS = 12;

const MODAL_SELECTOR =
  'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';

const ALERT_SELECTOR =
  '[role="alert"], [aria-live="assertive"], [aria-invalid="true"]';

const CONTROL_SELECTOR = [
  'button',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  'summary',
  'a[role="button"]',
  '[role="button"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="radio"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="tab"]',
].join(', ');

const LABEL_SKIP_TAGS: ReadonlySet<string> = new Set([
  'input',
  'select',
  'textarea',
  'button',
]);

function collapse(text: string, cap: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > cap ? clean.slice(0, cap) : clean;
}

function safeOptionText(opt: HTMLOptionElement, cap: number): string {
  if (isRedactedOrOverlay(opt)) return '';
  if (opt.hasAttribute('hidden') || opt.getAttribute('aria-hidden') === 'true') {
    return '';
  }
  const text = extractRedactedText(opt, { cap, skipHidden: true });
  if (text) return text;
  if (opt.querySelector('[data-sr-redact]')) return '';
  return collapse(opt.getAttribute('label') ?? '', cap);
}

function isElementVisible(el: Element, win: Window): boolean {
  if (isRedactedOrOverlay(el)) return false;
  if (el.closest('[hidden], [aria-hidden="true"], dialog:not([open])')) {
    return false;
  }

  const checkVis = (
    el as Element & {
      checkVisibility?: (opts?: {
        checkOpacity?: boolean;
        checkVisibilityCSS?: boolean;
      }) => boolean;
    }
  ).checkVisibility;

  if (typeof checkVis === 'function') {
    if (
      !checkVis.call(el, {
        checkOpacity: true,
        checkVisibilityCSS: true,
      })
    ) {
      return false;
    }
    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) return false;
    }
    return true;
  }

  // Fallback for environments without Element.checkVisibility (e.g. jsdom).
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const style = win.getComputedStyle(cur);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.opacity === '0'
    ) {
      return false;
    }
  }
  return true;
}

function resolveIdRefsText(doc: Document, idsAttr: string | null, cap = 160): string {
  if (!idsAttr) return '';
  const parts: string[] = [];
  for (const id of idsAttr.split(/\s+/)) {
    if (!id) continue;
    const ref = doc.getElementById(id);
    if (!ref || isRedactedOrOverlay(ref)) continue;
    const txt = extractRedactedText(ref, { cap, skipHidden: true });
    if (txt) parts.push(txt);
  }
  return collapse(parts.join(' '), cap);
}

function resolveAssociatedLabel(el: Element, doc: Document): string | undefined {
  const labeled = el as Partial<HTMLInputElement>;
  if (labeled.labels && labeled.labels.length > 0) {
    const texts = Array.from(labeled.labels)
      .filter((lbl) => !isRedactedOrOverlay(lbl))
      .map((lbl) =>
        extractRedactedText(lbl, {
          cap: 120,
          skipTags: LABEL_SKIP_TAGS,
          skipHidden: true,
        }),
      )
      .filter(Boolean);
    if (texts.length > 0) return collapse(texts.join(' '), 120);
  }

  if (el.id) {
    const escaped =
      typeof globalThis.CSS?.escape === 'function'
        ? globalThis.CSS.escape(el.id)
        : el.id.replace(/(["\\])/g, '\\$1');
    const explicit = doc.querySelector(`label[for="${escaped}"]`);
    if (explicit && !isRedactedOrOverlay(explicit)) {
      const txt = extractRedactedText(explicit, {
        cap: 120,
        skipTags: LABEL_SKIP_TAGS,
        skipHidden: true,
      });
      if (txt) return txt;
    }
  }

  const wrapping = el.closest('label');
  if (wrapping && !isRedactedOrOverlay(wrapping)) {
    const txt = extractRedactedText(wrapping, {
      cap: 120,
      skipTags: LABEL_SKIP_TAGS,
      skipHidden: true,
    });
    if (txt) return txt;
  }

  return undefined;
}

function detectActiveModal(
  doc: Document,
  win: Window,
): { element: Element; summary: NonNullable<KeyframeDomSnapshot['activeModal']> } | null {
  const candidates = Array.from(doc.querySelectorAll(MODAL_SELECTOR)).filter((el) =>
    isElementVisible(el, win),
  );
  if (candidates.length === 0) return null;

  // Pick the last visible modal in document order (topmost stacked layer).
  const modal = candidates[candidates.length - 1]!;
  const ariaLabel = modal.getAttribute('aria-label');
  const labelledBy = resolveIdRefsText(doc, modal.getAttribute('aria-labelledby'), 100);
  let headingFromDom = '';
  for (const headingEl of Array.from(
    modal.querySelectorAll('h1, h2, h3, h4, [role="heading"]'),
  )) {
    if (!isElementVisible(headingEl, win)) continue;
    const text = extractRedactedText(headingEl, { cap: 100, skipHidden: true });
    if (text) {
      headingFromDom = text;
      break;
    }
  }
  const heading =
    (ariaLabel && collapse(ariaLabel, 100)) ||
    labelledBy ||
    headingFromDom ||
    undefined;

  const role =
    modal.getAttribute('role') ??
    (modal.tagName.toLowerCase() === 'dialog' ? 'dialog' : undefined);

  return {
    element: modal,
    summary: {
      selector: bestSelector(modal),
      ...(heading ? { heading } : {}),
      ...(role ? { role } : {}),
    },
  };
}

function collectAlerts(
  doc: Document,
  win: Window,
  modalEl: Element | null,
): KeyframeAlertSummary[] {
  const orderedNodes: Element[] = [];
  const seenNodes = new Set<Element>();

  const pushMatches = (root: ParentNode) => {
    for (const node of Array.from(root.querySelectorAll(ALERT_SELECTOR))) {
      if (!seenNodes.has(node)) {
        seenNodes.add(node);
        orderedNodes.push(node);
      }
    }
  };

  if (modalEl) pushMatches(modalEl);
  pushMatches(doc);

  const alerts: KeyframeAlertSummary[] = [];
  const seenKeys = new Set<string>();

  for (const node of orderedNodes) {
    if (alerts.length >= MAX_KEYFRAME_ALERTS) break;
    if (!isElementVisible(node, win)) continue;

    const isInvalidField = node.getAttribute('aria-invalid') === 'true';
    const role = node.getAttribute('role') ?? undefined;

    if (isInvalidField && role !== 'alert') {
      const forSelector = bestSelector(node);
      const errMsg =
        resolveIdRefsText(doc, node.getAttribute('aria-errormessage'), 160) ||
        resolveIdRefsText(doc, node.getAttribute('aria-describedby'), 160) ||
        resolveAssociatedLabel(node, doc) ||
        'Invalid field';
      const key = `invalid::${forSelector}::${errMsg}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      alerts.push({
        text: errMsg,
        selector: forSelector,
        ...(role ? { role } : {}),
        forSelector,
      });
      continue;
    }

    const text = extractRedactedText(node, { cap: 160, skipHidden: true });
    if (!text) continue;
    const selector = bestSelector(node);
    const key = `alert::${selector}::${text}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    alerts.push({
      text,
      selector,
      ...(role ? { role } : {}),
    });
  }

  return alerts;
}

function summarizeControl(
  el: Element,
  doc: Document,
  win: Window,
): KeyframeControlSummary {
  const sensitive = isSensitiveInput(el);
  const descriptor = buildDescriptor(el);
  const label = resolveAssociatedLabel(el, doc);
  const heading = nearestHeading(el);

  const summary: KeyframeControlSummary = {
    descriptor,
    ...(label ? { label } : {}),
    ...(heading ? { heading } : {}),
  };

  if (el instanceof HTMLInputElement) {
    const type = (el.type || 'text').toLowerCase();
    summary.inputType = type;
    if (el.required || el.getAttribute('aria-required') === 'true') {
      summary.required = true;
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
      summary.disabled = true;
    }
    if (type === 'checkbox' || type === 'radio') {
      summary.checked = el.checked;
      summary.filled = el.checked;
    } else {
      summary.filled = el.value.trim().length > 0;
    }
    if (sensitive) {
      delete summary.descriptor.text;
    }
  } else if (el instanceof HTMLTextAreaElement) {
    summary.inputType = 'textarea';
    if (el.required || el.getAttribute('aria-required') === 'true') {
      summary.required = true;
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
      summary.disabled = true;
    }
    summary.filled = el.value.trim().length > 0;
    if (sensitive) {
      delete summary.descriptor.text;
    }
  } else if (el instanceof HTMLSelectElement) {
    summary.inputType = 'select';
    if (el.required || el.getAttribute('aria-required') === 'true') {
      summary.required = true;
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
      summary.disabled = true;
    }
    summary.filled = el.value.trim().length > 0;
    if (!sensitive) {
      const selectedOpt = el.selectedOptions?.[0] ?? el.options[el.selectedIndex];
      const selectedText = selectedOpt ? safeOptionText(selectedOpt, 80) : '';
      if (selectedText) {
        summary.descriptor.text = selectedText;
      } else {
        delete summary.descriptor.text;
      }
      const opts: string[] = [];
      for (const opt of Array.from(el.options)) {
        if (opts.length >= MAX_CONTROL_OPTIONS) break;
        if (opt.disabled && !opt.value) continue;
        const optLabel = safeOptionText(opt, 60);
        if (optLabel) opts.push(optLabel);
      }
      if (opts.length > 0) summary.options = opts;
    }
  } else {
    if (el.getAttribute('aria-required') === 'true') summary.required = true;
    if (
      (el as HTMLButtonElement).disabled === true ||
      el.getAttribute('aria-disabled') === 'true'
    ) {
      summary.disabled = true;
    }
    const ariaChecked = el.getAttribute('aria-checked');
    if (ariaChecked === 'true' || ariaChecked === 'false') {
      summary.checked = ariaChecked === 'true';
    }
    if (el.getAttribute('role') === 'listbox' && !sensitive) {
      const opts = Array.from(el.querySelectorAll('[role="option"]'))
        .filter((o) => isElementVisible(o, win))
        .slice(0, MAX_CONTROL_OPTIONS)
        .map((o) => extractRedactedText(o, { cap: 60, skipHidden: true }))
        .filter(Boolean);
      if (opts.length > 0) summary.options = opts;
    }
  }

  if (sensitive) {
    delete summary.descriptor.text;
    delete summary.options;
  }

  const ariaExpanded = el.getAttribute('aria-expanded');
  if (ariaExpanded === 'true' || ariaExpanded === 'false') {
    summary.ariaExpanded = ariaExpanded === 'true';
  }
  if (el.getAttribute('aria-invalid') === 'true') {
    summary.ariaInvalid = true;
  }

  return summary;
}

/**
 * Capture a bounded, secret-redacted interactive & validation snapshot of `doc`.
 */
export function captureKeyframeDomSnapshot(
  doc: Document = document,
): KeyframeDomSnapshot {
  const win = doc.defaultView ?? window;
  const modal = detectActiveModal(doc, win);
  const scopeRoot: ParentNode = modal ? modal.element : doc;

  const rawControls = Array.from(scopeRoot.querySelectorAll(CONTROL_SELECTOR)).filter(
    (el) => isElementVisible(el, win),
  );

  const truncatedControls = rawControls.length > MAX_KEYFRAME_CONTROLS;
  const controls = rawControls
    .slice(0, MAX_KEYFRAME_CONTROLS)
    .map((el) => summarizeControl(el, doc, win));

  const alerts = collectAlerts(doc, win, modal ? modal.element : null);

  const vw = win.innerWidth || doc.documentElement?.clientWidth || 0;
  const vh = win.innerHeight || doc.documentElement?.clientHeight || 0;

  return {
    url: doc.location?.href ?? '',
    title: doc.title ?? '',
    viewport: { w: vw, h: vh },
    ...(modal ? { activeModal: modal.summary } : {}),
    alerts,
    controls,
    ...(truncatedControls ? { truncatedControls: true } : {}),
  };
}
