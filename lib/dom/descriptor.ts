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
  'br',
  'tr',
  'td',
  'th',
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
  'header',
  'footer',
  'option',
]);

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

/** True when `el` is (or sits inside) a `[data-sr-redact]` region or recorder overlay. */
export function isRedactedOrOverlay(el: Element): boolean {
  if (isAnnotationOverlay(el)) return true;
  if (el.closest(OVERLAY_HOST_SELECTOR)) return true;
  if (el.closest('[data-sr-redact]')) return true;
  return false;
}

function isExcludedSubtreeNode(el: Element, skipHidden: boolean): boolean {
  if (isAnnotationOverlay(el)) return true;
  if (el.hasAttribute('data-sr-redact')) return true;
  const tag = el.tagName.toLowerCase();
  if (SKIPPED_TEXT_TAGS.has(tag)) return true;
  if (skipHidden) {
    if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') {
      return true;
    }
    if (tag === 'dialog' && !el.hasAttribute('open')) {
      return true;
    }
  }
  return false;
}

/**
 * Tree-walking text extractor that strictly skips `[data-sr-redact]` subtrees,
 * recorder overlays, `<script>`/`<style>`, and optionally hidden elements or
 * specified tag names (e.g. nested form controls inside wrapping `<label>`s).
 */
export function extractRedactedText(
  root: Element,
  opts?: {
    cap?: number;
    skipTags?: ReadonlySet<string>;
    skipHidden?: boolean;
  },
): string {
  const skipHidden = opts?.skipHidden ?? true;
  if (isRedactedOrOverlay(root)) return '';
  if (skipHidden && root.closest('[hidden], [aria-hidden="true"], dialog:not([open])')) {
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

  // Walk the DOM tree so `[data-sr-redact]`, overlay hosts, and hidden
  // descendants are strictly excluded from rendered text.
  const collapsed = extractRedactedText(el, { skipHidden: true });
  if (collapsed) return capText(collapsed, cap);

  // Form controls / images carry no text content but still show something.
  const tag = el.tagName.toLowerCase();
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

/** Text of the labels associated with a field (wrapping label, label[for], or aria-labelledby). */
function labelTexts(el: Element): string[] {
  const texts: string[] = [];
  const labels = (el as Partial<HTMLInputElement>).labels;
  if (labels) {
    for (const label of Array.from(labels)) {
      if (label.textContent) texts.push(label.textContent);
    }
  }
  const doc = el.ownerDocument;
  if (doc) {
    if (el.id && texts.length === 0) {
      const explicit = doc.querySelector(`label[for="${cssEscape(el.id)}"]`);
      if (explicit?.textContent) texts.push(explicit.textContent);
    }
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      for (const id of labelledBy.split(/\s+/)) {
        if (!id) continue;
        const ref = doc.getElementById(id);
        if (ref?.textContent) texts.push(ref.textContent);
      }
    }
  }
  return texts;
}

/**
 * True when an element is likely to hold a secret: `type=password`, or any of
 * its name/id/autocomplete/placeholder/aria-label attributes or associated
 * label text matching the sensitive patterns.
 */
export function isSensitiveInput(el: Element): boolean {
  const type = (el.getAttribute('type') ?? '').toLowerCase();
  if (type === 'password') return true;

  for (const attr of ['name', 'id', 'autocomplete', 'placeholder', 'aria-label'] as const) {
    const value = el.getAttribute(attr);
    if (value && isSensitiveHint(value)) return true;
  }
  return labelTexts(el).some(isSensitiveHint);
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

/** Resolve `aria-labelledby` id references to their combined visible text. */
function resolveLabelledBy(el: Element): string | undefined {
  const ids = el.getAttribute('aria-labelledby');
  if (!ids) return undefined;
  const doc = el.ownerDocument;
  if (!doc) return undefined;
  const parts: string[] = [];
  for (const id of ids.split(/\s+/)) {
    if (!id) continue;
    const ref = doc.getElementById(id);
    if (ref && !isRedactedOrOverlay(ref)) {
      const text = extractRedactedText(ref, { skipHidden: true });
      if (text) parts.push(text);
    }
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

  const ariaLabel = el.getAttribute('aria-label') ?? resolveLabelledBy(el);
  if (ariaLabel) descriptor.ariaLabel = ariaLabel;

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
