/**
 * Best-effort DOM element description, produced inside ISOLATED-world content
 * scripts. Turns a live `Element` into a serializable `ElementDescriptor` plus
 * the small helpers (selector synthesis, visible-text extraction, sensitive
 * input detection, nearest-heading lookup) the interaction/annotation capture
 * scripts rely on. Pure DOM: no `chrome`, no network, no global mutable state.
 */

import {
  ANNOTATION_HOST_ID,
  POINT_ANNOTATION_HOST_ID,
  isAnnotationOverlay,
} from '@/lib/dom/overlay';
import type { ElementDescriptor, Rect } from '@/lib/session/types';

// ----------------------------------------------------------------------------
// Constants
// ----------------------------------------------------------------------------

const OVERLAY_HOST_SELECTOR = `#${ANNOTATION_HOST_ID}, #${POINT_ANNOTATION_HOST_ID}`;
const SKIPPED_TEXT_TAGS: ReadonlySet<string> = new Set([
  'script',
  'style',
  'noscript',
  'template',
]);
const BLOCK_TEXT_TAGS: ReadonlySet<string> = new Set([
  'p',
  'div',
  'li',
  'ul',
  'ol',
  'dl',
  'br',
  'hr',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'caption',
  'dt',
  'dd',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'section',
  'article',
  'aside',
  'nav',
  'main',
  'header',
  'footer',
  'form',
  'fieldset',
  'legend',
  'figure',
  'figcaption',
  'blockquote',
  'pre',
  'address',
  'details',
  'summary',
  'dialog',
  'option',
]);

/**
 * Value-bearing form controls whose descendant text is their value / option
 * list rather than rendered label copy. Never flattened into another element's
 * text (a `<textarea>`'s text node is its default value).
 */
const VALUE_CONTROL_TAGS: ReadonlySet<string> = new Set(['textarea', 'select']);

/**
 * Custom value-bearing widgets. Their content is skipped while flattening the
 * text of an ancestor / label when the widget itself is sensitive.
 */
const CUSTOM_VALUE_CONTROL_SELECTOR =
  '[role="combobox"], [role="listbox"], [role="textbox"], [role="searchbox"], [role="spinbutton"], [contenteditable]:not([contenteditable="false"])';

/** Container controls whose descendants inherit sensitivity (e.g. options in a sensitive listbox). */
const SENSITIVE_CONTAINER_CONTROL_SELECTOR = `select, ${CUSTOM_VALUE_CONTROL_SELECTOR}`;

/** Matches names/ids/autocomplete tokens/placeholders of secret-bearing fields. */
const SENSITIVE_RE = /pass|secret|token|cc-|card|cvv|ssn/i;

/**
 * Secret-bearing hints that must be whole words of the normalized hint (see
 * `hintWords`), so "keyword", "monkey", "spinner" and "author" stay unredacted.
 */
const SENSITIVE_WORD_RE =
  /\b(?:(?:api|secret|private|access)\s?)?key\b|\bone\s?time\s?(?:code|pin)\b|\botp\b|\bpin(?:\s?code)?\b|\bcvc\b|\bmnemonic|\bseed\s?phrase\b|\bauth(?:orization)?\b|\bcredentials?\b/i;

/** Selector for heading-like elements used by `nearestHeading`. */
const HEADING_SELECTOR = 'h1,h2,h3,h4,h5,h6,[role="heading"],legend';

/** Containers that commonly carry a labelling heading for their contents. */
const LABELLED_CONTAINER_SELECTOR =
  'dialog,form,fieldset,section,article,aside,[role="dialog"],[role="region"],[role="group"]';

/** Max ancestors to include in a synthesized selector path. */
const MAX_SELECTOR_DEPTH = 4;

/** Default cap for `visibleText`. */
const DEFAULT_TEXT_CAP = 80;

// ----------------------------------------------------------------------------
// Small utilities
// ----------------------------------------------------------------------------

/** Escape a string for safe use in a CSS selector, with a manual fallback. */
function cssEscape(value: string): string {
  const css = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS;
  if (css && typeof css.escape === 'function') return css.escape(value);
  // Conservative fallback: escape anything that is not an identifier char.
  return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

/** Collapse all runs of whitespace to single spaces and trim. */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function capText(text: string, cap: number): string {
  const collapsed = collapseWhitespace(text);
  return collapsed.length > cap ? collapsed.slice(0, cap) : collapsed;
}

function isElement(node: Node | null): node is Element {
  return node != null && node.nodeType === 1;
}

function safeMatches(el: Element, selector: string): boolean {
  return typeof el.matches === 'function' && el.matches(selector);
}

function closestMatching(el: Element | null, selector: string): Element | null {
  if (!el) return null;
  if (typeof el.closest === 'function') return el.closest(selector);
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (safeMatches(cur, selector)) return cur;
  }
  return null;
}

/** Walk all wrapping ancestor `<label>` elements, nearest first, safe if `.closest` is absent. */
function wrappingLabels(el: Element): Element[] {
  const out: Element[] = [];
  let cur: Element | null = el.parentElement;
  while (cur) {
    if (typeof cur.closest === 'function') {
      const lbl = cur.closest('label');
      if (!lbl) break;
      out.push(lbl);
      cur = lbl.parentElement;
    } else {
      if (cur.tagName?.toLowerCase() === 'label') out.push(cur);
      cur = cur.parentElement;
    }
  }
  return out;
}

/** Find an element by id within `el`'s root (document, ShadowRoot, or detached subtree). */
function findElementById(el: Element, id: string): Element | null {
  const root =
    typeof el.getRootNode === 'function' ? el.getRootNode() : el.ownerDocument;
  if (
    root &&
    'getElementById' in root &&
    typeof (root as Document).getElementById === 'function'
  ) {
    const found = (root as Document).getElementById(id);
    if (found) return found;
  }
  if (
    root &&
    'querySelector' in root &&
    typeof (root as ParentNode).querySelector === 'function'
  ) {
    const found = (root as ParentNode).querySelector(`#${cssEscape(id)}`);
    if (found) return found;
  }
  return el.ownerDocument?.getElementById(id) ?? null;
}

/**
 * Collect raw text inside `root` while excluding `exclude` (typically the
 * control itself), without skipping `[hidden]` or `[data-sr-redact]` nodes so
 * screen-reader-only or redacted sensitivity labels are still detected while
 * a custom control's own options/value cannot cause false positives.
 */
function rawLabelText(root: Element, exclude: Element): string {
  if (root === exclude) return '';
  if (!root.firstChild) return root.textContent ?? '';
  const parts: string[] = [];
  const walk = (node: Node) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child === exclude) continue;
      if (child.nodeType === 3) {
        if (child.nodeValue) parts.push(child.nodeValue);
      } else if (child.nodeType === 1) {
        const childEl = child as Element;
        const childTag = childEl.tagName.toLowerCase();
        // Never treat nested value-bearing controls' options or values as label copy.
        if (
          VALUE_CONTROL_TAGS.has(childTag) ||
          safeMatches(childEl, CUSTOM_VALUE_CONTROL_SELECTOR)
        ) {
          continue;
        }
        const isBlock = BLOCK_TEXT_TAGS.has(childTag);
        if (isBlock) parts.push(' ');
        walk(childEl);
        if (isBlock) parts.push(' ');
      }
    }
  };
  walk(root);
  return parts.join('');
}

/** True when `el` is (or sits inside) a `[data-sr-redact]` region or recorder overlay. */
export function isRedactedOrOverlay(el: Element): boolean {
  if (isAnnotationOverlay(el)) return true;
  if (closestMatching(el, OVERLAY_HOST_SELECTOR)) return true;
  if (closestMatching(el, '[data-sr-redact]')) return true;
  return false;
}

/** True when CSS hides `el` (display:none / visibility:hidden / content-visibility). */
function isCssHidden(el: Element, checkAncestors = false): boolean {
  const checkVis = (
    el as Element & {
      checkVisibility?: (opts?: { checkVisibilityCSS?: boolean }) => boolean;
    }
  ).checkVisibility;
  if (typeof checkVis === 'function') {
    if (checkVis.call(el, { checkVisibilityCSS: true })) return false;
    // `display: contents` boxes report "not visible" because they generate no
    // box of their own, yet their children render normally: judge those
    // children individually instead of dropping the whole subtree.
    const view = el.ownerDocument?.defaultView;
    if (view && view.getComputedStyle(el).display === 'contents') {
      if (!checkAncestors) return false;
      return el.parentElement ? isCssHidden(el.parentElement, true) : false;
    }
    return true;
  }
  // Fallback for environments without Element.checkVisibility (e.g. jsdom).
  const view = el.ownerDocument?.defaultView;
  if (!view || typeof view.getComputedStyle !== 'function') return false;
  for (
    let cur: Element | null = el;
    cur;
    cur = checkAncestors ? cur.parentElement : null
  ) {
    const style = view.getComputedStyle(cur);
    if (style.display === 'none' || style.visibility === 'hidden') return true;
  }
  return false;
}

/**
 * True when `el` holds a value rather than label copy and must never be
 * flattened into an ancestor's text: native `<textarea>`/`<select>` always, and
 * custom value widgets (combobox, listbox, textbox, contenteditable, …) or
 * their `[role="option"]` items when they are sensitive.
 */
function isValueBearingDescendant(el: Element, tag: string): boolean {
  if (VALUE_CONTROL_TAGS.has(tag)) return true;
  return (
    (safeMatches(el, CUSTOM_VALUE_CONTROL_SELECTOR) ||
      el.getAttribute('role') === 'option') &&
    isSensitiveInput(el)
  );
}

function isExcludedSubtreeNode(el: Element, skipHidden: boolean): boolean {
  if (isAnnotationOverlay(el)) return true;
  if (el.hasAttribute('data-sr-redact')) return true;
  const tag = el.tagName.toLowerCase();
  if (SKIPPED_TEXT_TAGS.has(tag)) return true;
  if (isValueBearingDescendant(el, tag)) return true;
  if (skipHidden) {
    if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') {
      return true;
    }
    if (tag === 'dialog' && !el.hasAttribute('open')) {
      return true;
    }
    // `<option>`s inside a dropdown `<select>` have no layout box of their own,
    // so CSS visibility is meaningless for them (`hidden` is handled above).
    if (tag !== 'option' && tag !== 'optgroup' && isCssHidden(el)) return true;
  }
  return false;
}

export interface ExtractTextOptions {
  /** Max characters returned (after whitespace collapse). */
  cap?: number;
  /** Descendant tag names whose subtrees are skipped (e.g. nested controls in a `<label>`). */
  skipTags?: ReadonlySet<string>;
  /** Descendant predicate whose subtrees are skipped (e.g. the labelled control itself). */
  skipElement?: (el: Element) => boolean;
  /**
   * Skip `[hidden]`, `aria-hidden="true"`, closed `<dialog>` and CSS-hidden
   * descendants (default `true`). Pass `false` for `aria-labelledby` targets,
   * which the accessible-name algorithm reads even when hidden.
   */
  skipHidden?: boolean;
  /**
   * Also return `''` when `root` itself sits inside a `[hidden]` /
   * `aria-hidden="true"` / closed-dialog ancestor. Defaults to `skipHidden`.
   */
  checkAncestors?: boolean;
}

/**
 * Tree-walking text extractor that strictly skips `[data-sr-redact]` subtrees,
 * recorder overlays, `<script>`/`<style>`, value-bearing controls (`<textarea>`,
 * `<select>`, sensitive custom widgets), and optionally hidden elements or
 * specified tag names (e.g. nested form controls inside wrapping `<label>`s).
 */
export function extractRedactedText(
  root: Element,
  opts?: ExtractTextOptions,
): string {
  const skipHidden = opts?.skipHidden ?? true;
  const checkAncestors = opts?.checkAncestors ?? skipHidden;
  if (isRedactedOrOverlay(root)) return '';
  const rootTag = root.tagName.toLowerCase();
  if (SKIPPED_TEXT_TAGS.has(rootTag)) return '';
  if (isValueBearingDescendant(root, rootTag)) return '';
  if (
    checkAncestors &&
    closestMatching(root, '[hidden], [aria-hidden="true"], dialog:not([open])')
  ) {
    return '';
  }
  if (
    skipHidden &&
    rootTag !== 'option' &&
    rootTag !== 'optgroup' &&
    isCssHidden(root, checkAncestors)
  ) {
    return '';
  }

  const parts: string[] = [];
  const walk = (node: Node) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 3) {
        if (child.nodeValue) parts.push(child.nodeValue);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as Element;
      if (isExcludedSubtreeNode(el, skipHidden)) continue;
      const tag = el.tagName.toLowerCase();
      if (opts?.skipTags?.has(tag)) continue;
      if (opts?.skipElement?.(el)) continue;
      const isBlock = BLOCK_TEXT_TAGS.has(tag);
      if (isBlock) parts.push(' ');
      walk(el);
      if (isBlock) parts.push(' ');
    }
  };
  walk(root);

  const collapsed = collapseWhitespace(parts.join(''));
  if (!collapsed) return '';
  return typeof opts?.cap === 'number' ? capText(collapsed, opts.cap) : collapsed;
}

// ----------------------------------------------------------------------------
// visibleText
// ----------------------------------------------------------------------------

/**
 * Human-visible text for an element: its rendered text content with whitespace
 * collapsed and trimmed, capped at `cap` (default 80). Falls back to form-control
 * value/placeholder and image alt text when there is no text content.
 */
export function visibleText(el: Element, cap: number = DEFAULT_TEXT_CAP): string {
  if (isRedactedOrOverlay(el)) return '';

  const html = el as HTMLElement & {
    value?: string;
    placeholder?: string;
    alt?: string;
  };

  const tag = el.tagName.toLowerCase();

  // Walk the DOM tree so `[data-sr-redact]`, overlay hosts, and hidden
  // descendants are strictly excluded from rendered text. A `<textarea>`'s
  // text node is its default value, a `<select>`'s is its option list, and a
  // sensitive custom value widget (or a descendant such as `[role="option"]`)
  // carries secret values, so those are never walked. Ancestors are not checked
  // for hidden state: an element under an `aria-hidden` region is still
  // rendered and clickable.
  const isSensitiveValueControl =
    (VALUE_CONTROL_TAGS.has(tag) ||
      closestMatching(el, SENSITIVE_CONTAINER_CONTROL_SELECTOR) !== null) &&
    isSensitiveInput(el);
  const collapsed = isSensitiveValueControl
    ? ''
    : extractRedactedText(el, { skipHidden: true, checkAncestors: false });
  if (collapsed) return capText(collapsed, cap);

  // Form controls / images carry no text content but still show something.
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    // Never surface the value of a sensitive field as "text" — that would leak
    // a password/token into the descriptor even though the captured value is
    // redacted elsewhere. Fall through to placeholder / aria-label / name.
    const val =
      !isSensitiveInput(el) && typeof html.value === 'string' ? html.value : '';
    if (val) return capText(val, cap);
    const ph = typeof html.placeholder === 'string' ? html.placeholder : '';
    if (ph) return capText(ph, cap);
  }
  if (tag === 'img') {
    const alt = typeof html.alt === 'string' ? html.alt : el.getAttribute('alt') ?? '';
    if (alt) return capText(alt, cap);
  }

  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel) return capText(ariaLabel, cap);

  return '';
}

// ----------------------------------------------------------------------------
// isSensitiveInput
// ----------------------------------------------------------------------------

/** Split camelCase, snake_case and kebab-case into space-separated words. */
function hintWords(hint: string): string {
  return hint
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[^A-Za-z\d]+/g, ' ');
}

function isSensitiveHint(hint: string): boolean {
  return SENSITIVE_RE.test(hint) || SENSITIVE_WORD_RE.test(hintWords(hint));
}

/**
 * `<label>` elements associated with `el`, in document priority order:
 *   - labelable elements (`input`, `select`, `textarea`, `button`, …): `el.labels`
 *     (covers both `label[for]` and a wrapping `<label>`);
 *   - non-labelable custom controls (`[role="listbox"]`, `[role="combobox"]`, …):
 *     all matching `label[for="<id>"]` elements plus the nearest wrapping `<label>`.
 *
 * Shared by `isSensitiveInput` and keyframe label resolution so the two can
 * never disagree about which label describes a control.
 */
export function associatedLabels(el: Element): Element[] {
  const out: Element[] = [];
  const push = (lbl: Element | null | undefined) => {
    if (lbl && !out.includes(lbl)) out.push(lbl);
  };
  const labels = (el as Partial<HTMLInputElement>).labels;
  if (labels && labels.length > 0) {
    for (const label of Array.from(labels)) push(label);
    return out;
  }
  if (el.id) {
    const selector = `label[for="${cssEscape(el.id)}"]`;
    const root =
      typeof el.getRootNode === 'function' ? el.getRootNode() : el.ownerDocument;
    if (
      root &&
      'querySelectorAll' in root &&
      typeof (root as ParentNode).querySelectorAll === 'function'
    ) {
      for (const explicit of Array.from(
        (root as ParentNode).querySelectorAll(selector),
      )) {
        push(explicit);
      }
    }
    if (out.length === 0 && el.ownerDocument && root !== el.ownerDocument) {
      for (const explicit of Array.from(
        el.ownerDocument.querySelectorAll(selector),
      )) {
        push(explicit);
      }
    }
  }
  const wrappers = wrappingLabels(el);
  if (wrappers.length > 0) push(wrappers[0]);
  return out;
}

/** Text of the labels associated with a field (wrapping label(s), label[for], or aria-labelledby). */
function labelTexts(el: Element): string[] {
  const texts: string[] = [];
  const seen = new Set<Element>();
  const addLabel = (lbl: Element) => {
    if (seen.has(lbl)) return;
    seen.add(lbl);
    const txt = rawLabelText(lbl, el);
    if (txt) texts.push(txt);
  };

  for (const label of associatedLabels(el)) {
    addLabel(label);
  }
  // Check outer nested wrapping `<label>` ancestors too (even if `el.labels`,
  // `label[for]`, an inner `<label>`, or `aria-labelledby` already matched).
  for (const label of wrappingLabels(el)) {
    addLabel(label);
  }
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    for (const id of labelledBy.split(/\s+/)) {
      if (!id) continue;
      const ref = findElementById(el, id);
      if (ref) addLabel(ref);
    }
  }
  return texts;
}

/**
 * True when an element is likely to hold a secret: `type=password`, or any of
 * its name/id/autocomplete/placeholder/aria-label attributes, associated label
 * text, or an enclosing sensitive value control matching the sensitive patterns.
 */
export function isSensitiveInput(el: Element): boolean {
  const type = (el.getAttribute('type') ?? '').toLowerCase();
  if (type === 'password') return true;

  for (const attr of ['name', 'id', 'autocomplete', 'placeholder', 'aria-label'] as const) {
    const value = el.getAttribute(attr);
    if (value && isSensitiveHint(value)) return true;
  }
  if (labelTexts(el).some(isSensitiveHint)) return true;

  // Descendants inside a sensitive `<select>` or custom ARIA value control
  // (e.g. `[role="option"]` inside a sensitive `[role="listbox"]`) inherit the
  // enclosing control's sensitivity.
  const ownerControl = closestMatching(
    el.parentElement,
    SENSITIVE_CONTAINER_CONTROL_SELECTOR,
  );
  if (ownerControl && isSensitiveInput(ownerControl)) return true;

  return false;
}

// ----------------------------------------------------------------------------
// bestSelector
// ----------------------------------------------------------------------------

/** Meaningful class tokens for a `tag.class` segment (skip empties). */
function classSegment(el: Element): string {
  const classes: string[] = [];
  for (const cls of Array.from(el.classList)) {
    if (cls) classes.push(`.${cssEscape(cls)}`);
    if (classes.length >= 3) break; // keep segments short
  }
  return classes.join('');
}

/** 1-based index of `el` among same-tag siblings, for `:nth-of-type`. */
function nthOfType(el: Element): number {
  const tag = el.tagName;
  let index = 1;
  let sib = el.previousElementSibling;
  while (sib) {
    if (sib.tagName === tag) index++;
    sib = sib.previousElementSibling;
  }
  return index;
}

/** Selector segment identifying `el` relative to its siblings. */
function segmentFor(el: Element, preferClasses: boolean): string {
  const tag = el.tagName.toLowerCase();
  if (preferClasses) {
    const classes = classSegment(el);
    if (classes) return `${tag}${classes}`;
  }
  // Disambiguate by position when there is more than one same-tag sibling.
  const parent = el.parentElement;
  if (parent) {
    let sameTag = 0;
    for (const child of Array.from(parent.children)) {
      if (child.tagName === el.tagName) sameTag++;
      if (sameTag > 1) break;
    }
    if (sameTag > 1) return `${tag}:nth-of-type(${nthOfType(el)})`;
  }
  return tag;
}

/**
 * A best-effort CSS selector for `el`, in priority order:
 *   1. `#id` (when the id is present)
 *   2. `[data-testid="…"]`
 *   3. a short `tag.class` / `:nth-of-type` ancestor path (max depth ~4),
 *      anchored on an ancestor id when one is found along the way.
 */
export function bestSelector(el: Element): string {
  if (el.id) return `#${cssEscape(el.id)}`;

  const testId = el.getAttribute('data-testid');
  if (testId) return `[data-testid="${cssEscape(testId)}"]`;

  const segments: string[] = [segmentFor(el, true)];
  let cur = el.parentElement;
  let depth = 0;

  while (cur && depth < MAX_SELECTOR_DEPTH) {
    if (cur.id) {
      segments.unshift(`#${cssEscape(cur.id)}`);
      return segments.join(' > ');
    }
    if (cur === cur.ownerDocument?.documentElement || cur.tagName === 'BODY') {
      break;
    }
    segments.unshift(segmentFor(cur, false));
    cur = cur.parentElement;
    depth++;
  }

  return segments.join(' > ');
}

// ----------------------------------------------------------------------------
// nearestHeading
// ----------------------------------------------------------------------------

/**
 * Resolve `aria-labelledby` id references to their combined text. Referenced
 * nodes are read even when hidden (per the accessible-name algorithm), but
 * redacted/overlay subtrees are always skipped, and the labelled element's own
 * content is never included (a self-reference such as the APG
 * `aria-labelledby="label-id own-id"` combobox pattern would otherwise surface
 * the control's value).
 */
function resolveLabelledBy(el: Element): string | undefined {
  const ids = el.getAttribute('aria-labelledby');
  if (!ids) return undefined;
  const parts: string[] = [];
  for (const id of ids.split(/\s+/)) {
    if (!id) continue;
    const ref = findElementById(el, id);
    if (!ref || ref === el || isRedactedOrOverlay(ref)) continue;
    const text = extractRedactedText(ref, {
      skipHidden: false,
      skipElement: (node) => node === el,
    });
    if (text) parts.push(text);
  }
  const joined = parts.join(' ');
  return joined ? capText(joined, DEFAULT_TEXT_CAP) : undefined;
}

/** A labelling string derived from a container element, if any. */
function containerLabel(el: Element): string | undefined {
  if (isRedactedOrOverlay(el)) return undefined;

  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel && collapseWhitespace(ariaLabel)) {
    return capText(ariaLabel, DEFAULT_TEXT_CAP);
  }

  const labelledBy = resolveLabelledBy(el);
  if (labelledBy) return labelledBy;

  if (el.matches(LABELLED_CONTAINER_SELECTOR)) {
    for (const heading of Array.from(el.querySelectorAll(HEADING_SELECTOR))) {
      if (isRedactedOrOverlay(heading)) continue;
      const text = visibleText(heading);
      if (text) return text;
    }
  }
  return undefined;
}

/**
 * Nearest contextual heading for `el`: walk ancestors, and at each level prefer
 * a heading among the preceding siblings, then a labelling container (aria-label,
 * aria-labelledby, or a heading/legend within a dialog/form/section). Returns
 * the first match found, or `undefined`.
 */
export function nearestHeading(el: Element): string | undefined {
  for (let cur: Element | null = el; isElement(cur); cur = cur.parentElement) {
    // Headings typically precede the content they label.
    for (
      let sib = cur.previousElementSibling;
      sib;
      sib = sib.previousElementSibling
    ) {
      if (sib.matches(HEADING_SELECTOR) && !isRedactedOrOverlay(sib)) {
        const text = visibleText(sib);
        if (text) return text;
      }
    }

    // The ancestor itself may be (or contain) the labelling element.
    if (cur !== el) {
      if (cur.matches(HEADING_SELECTOR) && !isRedactedOrOverlay(cur)) {
        const text = visibleText(cur);
        if (text) return text;
      }
      const label = containerLabel(cur);
      if (label) return label;
    }
  }
  return undefined;
}

// ----------------------------------------------------------------------------
// buildDescriptor
// ----------------------------------------------------------------------------

function boundingRect(el: Element): Rect | undefined {
  if (typeof el.getBoundingClientRect !== 'function') return undefined;
  const r = el.getBoundingClientRect();
  if (!r) return undefined;
  return {
    x: Math.round(r.left),
    y: Math.round(r.top),
    w: Math.round(r.width),
    h: Math.round(r.height),
  };
}

/**
 * Build a serializable `ElementDescriptor` for a live element: tag, id, ARIA
 * role/label, form name, capped visible text, a best-effort selector, and the
 * on-screen rect. Does not mutate the element.
 */
export function buildDescriptor(el: Element): ElementDescriptor {
  const descriptor: ElementDescriptor = {
    tag: el.tagName.toLowerCase(),
  };

  if (el.id) descriptor.id = el.id;

  const role = el.getAttribute('role');
  if (role) descriptor.role = role;

  // Inside a `[data-sr-redact]` region or recorder overlay, no author-supplied
  // copy (text or ARIA label) is emitted; only structural identity remains.
  if (!isRedactedOrOverlay(el)) {
    const ariaLabel = el.getAttribute('aria-label') ?? resolveLabelledBy(el);
    if (ariaLabel) descriptor.ariaLabel = ariaLabel;
  }

  const name = el.getAttribute('name');
  if (name) descriptor.name = name;

  const text = visibleText(el);
  if (text) descriptor.text = text;

  const selector = bestSelector(el);
  if (selector) descriptor.selector = selector;

  const rect = boundingRect(el);
  if (rect) descriptor.rect = rect;

  return descriptor;
}
