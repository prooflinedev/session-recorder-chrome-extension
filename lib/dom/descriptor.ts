/**
 * Best-effort DOM element description, produced inside ISOLATED-world content
 * scripts. Turns a live `Element` into a serializable `ElementDescriptor` plus
 * the small helpers (selector synthesis, visible-text extraction,
 * nearest-heading lookup) the interaction/annotation capture scripts rely on. Pure DOM: no `chrome`, no network.
 */

import { REDACTED } from '@/lib/capture/redaction';
import { ariaLabelsOf, isSensitiveInput, TEXT_CONTROLS } from './private-fields';
import { isInside, matches } from './shadow';
import { holdsPrivateSuggestions, isPrivateSuggestion } from './suggestions';
import type { ElementDescriptor, Rect } from '@/lib/session/types';

// ----------------------------------------------------------------------------
// Constants
// ----------------------------------------------------------------------------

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

// ----------------------------------------------------------------------------
// visibleText
// ----------------------------------------------------------------------------

/**
 * Human-visible text for an element: its rendered text content with whitespace
 * collapsed and trimmed, capped at `cap` (default 80). Falls back to form-control
 * value/placeholder and image alt text when there is no text content.
 */
export function visibleText(el: Element, cap: number = DEFAULT_TEXT_CAP): string {
  return hasPrivateText(el) ? REDACTED : publicText(el, cap);
}

function publicText(el: Element, cap: number): string {
  const html = el as HTMLElement & {
    value?: string;
    placeholder?: string;
    alt?: string;
  };

  // Prefer rendered text; textContent is used as a jsdom-friendly fallback.
  const raw =
    (typeof html.innerText === 'string' && html.innerText) ||
    el.textContent ||
    '';
  const collapsed = collapseWhitespace(raw);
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
// Private text
// ----------------------------------------------------------------------------

/** Parts that somebody masked by hand. The script that covers the picture knows them; both run in the same page. */
const maskedByHand = () => (globalThis as { __prooflineMasked?: () => Element[] }).__prooflineMasked?.() ?? [];

/**
 * True when the element itself is private content: inside a marked region, a
 * part masked by hand, a private suggestion list, or a private control. Its id,
 * name and selector can repeat that content.
 */
export function isInsidePrivate(el: Element): boolean {
  if (el.closest('[data-sr-redact]') || isPrivateSuggestion(el) || maskedByHand().some((part) => isInside(el, part))) return true;
  let field = el.parentElement?.closest(TEXT_CONTROLS);
  while (field) {
    if (isSensitiveInput(field)) return true;
    field = field.parentElement?.closest(TEXT_CONTROLS);
  }
  return false;
}

/**
 * Text can come from a child of the clicked element, or from a selection
 * spanning several siblings. Check both directions before reading innerText.
 * An input's value is separate from its DOM text and guarded in publicText.
 */
export function hasPrivateText(el: Element, range?: Range): boolean {
  if (isInsidePrivate(el) || (matches(el, TEXT_CONTROLS) && isSensitiveInput(el))) return true;
  const included = (node: Element) => !range || range.intersectsNode(node);
  for (const child of el.querySelectorAll(`${TEXT_CONTROLS},[data-sr-redact]`)) {
    if (included(child) && (child.hasAttribute('data-sr-redact') || isSensitiveInput(child))) return true;
  }
  return maskedByHand().some((part) => isInside(part, el) && included(part)) || holdsPrivateSuggestions(el, included);
}

// ----------------------------------------------------------------------------
// bestSelector
// ----------------------------------------------------------------------------

/** The id of an element. A form with a field named "id" has that field as its `id` property. */
const idOf = (el: Element) => el.getAttribute('id');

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
  const id = idOf(el);
  if (id) return `#${cssEscape(id)}`;

  const testId = el.getAttribute('data-testid');
  if (testId) return `[data-testid="${cssEscape(testId)}"]`;

  const segments: string[] = [segmentFor(el, true)];
  let cur = el.parentElement;
  let depth = 0;

  while (cur && depth < MAX_SELECTOR_DEPTH) {
    const around = idOf(cur);
    if (around) {
      segments.unshift(`#${cssEscape(around)}`);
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
  const parts: string[] = [];
  for (const ref of ariaLabelsOf(el)) {
    if (hasPrivateText(ref)) return REDACTED;
    const text = collapseWhitespace(ref.textContent ?? '');
    if (text) parts.push(text);
  }
  const joined = parts.join(' ');
  return joined ? capText(joined, DEFAULT_TEXT_CAP) : undefined;
}

/** A labelling string derived from a container element, if any. */
function containerLabel(el: Element): string | undefined {
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel && collapseWhitespace(ariaLabel)) {
    return capText(ariaLabel, DEFAULT_TEXT_CAP);
  }

  const labelledBy = resolveLabelledBy(el);
  if (labelledBy) return labelledBy;

  if (matches(el, LABELLED_CONTAINER_SELECTOR)) {
    const heading = el.querySelector(HEADING_SELECTOR);
    if (heading) {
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
      if (matches(sib, HEADING_SELECTOR)) {
        const text = visibleText(sib);
        if (text) return text;
      }
    }

    // The ancestor itself may be (or contain) the labelling element.
    if (cur !== el) {
      if (matches(cur, HEADING_SELECTOR)) {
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
  const rect = boundingRect(el);
  if (rect) descriptor.rect = rect;

  // IDs, names and selectors can repeat the contents of a private option.
  if (isInsidePrivate(el)) return { ...descriptor, text: REDACTED };

  const id = idOf(el);
  if (id) descriptor.id = id;

  const role = el.getAttribute('role');
  if (role) descriptor.role = role;

  // A private control, or a container around one, is still named by the site.
  const isPrivate = hasPrivateText(el);
  const ariaLabel = isPrivate ? undefined : el.getAttribute('aria-label') ?? resolveLabelledBy(el);
  if (ariaLabel) descriptor.ariaLabel = ariaLabel;

  const name = el.getAttribute('name');
  if (name) descriptor.name = name;

  const text = isPrivate ? REDACTED : publicText(el, DEFAULT_TEXT_CAP);
  if (text) descriptor.text = text;

  const selector = bestSelector(el);
  if (selector) descriptor.selector = selector;

  return descriptor;
}
