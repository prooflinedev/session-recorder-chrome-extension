// Finds the lists that belong to private fields. A list repeats what was typed
// and usually offers the person's own name, so it is as private as the field.
import { byId, has, isPassword, isSensitiveInput, TYPED_FIELDS, watchPasswords } from './private-fields';
import { elementsAt, isInside, matches, parentOf, shadowOf } from './shadow';

/** Attributes a box uses to point at its suggestion list. */
const LIST_LINKS = ['aria-controls', 'aria-owns', 'list'] as const;
/** A box that filters one of these points at it too. */
const NOT_A_LIST = 'table,main';

/** A list opens at most this far above or below its field, in page pixels. Points this far away are looked at. */
const NEAR = 28;
const GAPS = [4, 14, 26];

/** The focused element, looking inside shadow roots. */
export function deepActiveElement(doc: Document): Element | null {
  let active = doc.activeElement;
  for (let inner = active; inner; inner = shadowOf(inner)?.activeElement ?? null) active = inner;
  return active;
}

/** The box that had focus last. */
let lastFocused: Element | undefined;
/** Lists and pop-ups that were there before the box got focus, so they are not its suggestions. */
let earlier: ReadonlySet<Element> = new Set();
/** Lists that were opened for a box without being linked to it. They are private until they are gone. */
const opened = new Map<Element, Element>();
/** What was private when the mouse was pressed last. A list can be gone when the click arrives. */
let pressed: readonly Element[] = [];

const isShown = (el: Element) => el.getClientRects().length > 0 && el.checkVisibility?.({ opacityProperty: true }) !== false;

/** Every open listbox that the box can see. */
function listboxes(field: Element): Element[] {
  const roots = new Set([field.ownerDocument, field.getRootNode() as Document | ShadowRoot]);
  return [...roots].flatMap((root) => [...root.querySelectorAll('[role=listbox]')]);
}

/** Whether a list is right above or below a field. */
function isNear(list: Element, field: Element): boolean {
  const a = list.getBoundingClientRect(), b = field.getBoundingClientRect();
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom + NEAR && a.bottom >= b.top - NEAR;
}

/** Boxes right above and below a field that are laid over the page, from the inside out. */
function popUpsAt(field: Element): Set<Element> {
  const popUps = new Set<Element>();
  const { left, right, top, bottom, width } = field.getBoundingClientRect();
  if (!width || !matches(field, TYPED_FIELDS)) return popUps;
  const seen = new Set<Node>();
  for (let at: Node | null = field; at; at = parentOf(at)) seen.add(at);
  for (const x of [left + Math.min(16, width / 2), (left + right) / 2]) {
    for (const y of GAPS.flatMap((gap) => [top - gap, bottom + gap])) {
      for (const hit of elementsAt(field.ownerDocument, x, y)) {
        for (let at: Node | null = hit; at && !seen.has(at); at = parentOf(at)) {
          seen.add(at);
          if (at instanceof Element && (/absolute|fixed/.test(getComputedStyle(at).position) || matches(at, '[popover]'))) popUps.add(at);
        }
      }
    }
  }
  return popUps;
}

/** Whether a pop-up beside a field can be its list: about as wide, unlike a bar across the page, and without fields of its own. */
function canBeList(popUp: Element, field: Element): boolean {
  const { width } = popUp.getBoundingClientRect();
  return width <= Math.max(2 * field.getBoundingClientRect().width, 400) &&
    width < field.ownerDocument.documentElement.clientWidth && isNear(popUp, field) && !has(popUp, TYPED_FIELDS);
}

/**
 * Pressing an option focuses the option, its list, or the nearest focusable
 * parent of either. None of these is another box the user moved to.
 */
function isAroundList(target: Element): boolean {
  return !!target.closest('[role=listbox]') || !!target.querySelector('[role=listbox]') ||
    (!!lastFocused && target !== lastFocused && isInside(lastFocused, target));
}

/**
 * Remembers which box had focus, and what was around it then. Pressing the
 * mouse on a suggestion moves focus out of the box before the click arrives,
 * and an unlinked list would then no longer be known as private. Also
 * remembers which boxes were for a password. Returns a function that stops it.
 */
export function trackFocus(doc: Document): () => void {
  const stopWatching = watchPasswords(doc);
  const around = (field: Element) => new Set([...popUpsAt(field), ...listboxes(field).filter(isShown)]);
  /** What was around the box that is being pressed: the press itself can open its list, before the box gets focus. */
  let atPress: { field: Element; around: ReadonlySet<Element> } | undefined;
  const remember = (target: EventTarget | null | undefined) => {
    if (!(target instanceof Element)) return;
    isPassword(target);
    if (target === lastFocused || isAroundList(target)) return;
    earlier = atPress?.field === target ? atPress.around : around(target);
    lastFocused = target;
  };
  const onFocus = (e: Event) => remember(e.composedPath()[0]);
  const onPress = (e?: Event) => {
    // Focus moves inside one component are not announced to the document.
    remember(deepActiveElement(doc));
    pressed = lastFocused ? privateSuggestionLists(lastFocused) : [];
    const target = e?.composedPath()[0];
    atPress = target instanceof Element && matches(target, TYPED_FIELDS) ? { field: target, around: around(target) } : undefined;
  };
  onPress();
  doc.addEventListener('focusin', onFocus, true);
  doc.addEventListener('pointerdown', onPress, true);
  return () => {
    stopWatching();
    doc.removeEventListener('focusin', onFocus, true);
    doc.removeEventListener('pointerdown', onPress, true);
    lastFocused = undefined;
    earlier = new Set();
    pressed = [];
    opened.clear();
  };
}

/** Whether the field has focus, or focus just moved from it into a list or nowhere. */
function ownsOpenLists(field: Element): boolean {
  const active = deepActiveElement(field.ownerDocument);
  if (active === field) return true;
  if (field !== lastFocused || !field.isConnected) return false;
  return !active || isAroundList(active);
}

/**
 * Suggestion lists of a private box: the lists it controls or owns, its
 * datalist, the list holding its active option and, while it has focus or its
 * option is being pressed, what opened since then: any listbox, or a pop-up
 * right above or below it (some sites do not link the list).
 */
export function privateSuggestionLists(field: Element, isPrivate = isSensitiveInput(field)): Element[] {
  if (!isPrivate) return [];
  const lists = new Set<Element>();
  for (const attr of LIST_LINKS) {
    for (const id of (field.getAttribute(attr) ?? '').split(/\s+/)) {
      const list = id ? byId(field, id) : null;
      if (list && !matches(list, NOT_A_LIST)) lists.add(list);
    }
  }
  const activeId = field.getAttribute('aria-activedescendant');
  const active = activeId ? byId(field, activeId) : null;
  if (active) lists.add(active.closest('[role=listbox]') ?? active);
  if (ownsOpenLists(field)) {
    for (const list of listboxes(field)) if (!earlier.has(list) || isNear(list, field)) opened.set(list, field);
    // Nobody suggests passwords. What opens there explains what they must look like.
    const popUps = isPassword(field) ? [] : [...popUpsAt(field)];
    for (const popUp of popUps) if (!earlier.has(popUp) && canBeList(popUp, field)) opened.set(popUp, field);
  }
  for (const [list, owner] of opened) {
    if (owner === field) lists.add(list);
    if (!isShown(list)) opened.delete(list);
  }
  return [...lists];
}

/** Include controls in the same shadow tree even when focus has moved to an option. */
function* privateListsFor(el: Element): Iterable<Element> {
  yield* pressed;
  const doc = el.ownerDocument;
  const root = el.getRootNode();
  const selector = '[aria-controls],[aria-owns],[list],[aria-activedescendant]';
  const fields = new Set<Element>(doc.querySelectorAll(selector));
  if (root instanceof ShadowRoot) {
    for (const field of root.querySelectorAll(selector)) fields.add(field);
  }
  const active = deepActiveElement(doc);
  if (active) fields.add(active);
  if (lastFocused?.ownerDocument === doc) fields.add(lastFocused);
  for (const field of fields) yield* privateSuggestionLists(field);
}

/** True when the element is part of a private box's suggestion list. */
export function isPrivateSuggestion(el: Element): boolean {
  for (const list of privateListsFor(el)) if (isInside(el, list)) return true;
  return false;
}

/** Whether a private box's suggestion list is inside the element, or inside the marked part of it. */
export function holdsPrivateSuggestions(el: Element, included: (node: Element) => boolean): boolean {
  for (const list of privateListsFor(el)) if (isInside(list, el) && included(list)) return true;
  return false;
}
