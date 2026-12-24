// Finds the private regions of the page in viewport (CSS pixel) coordinates.
// It only measures elements. It never copies or renders the page, so it stays
// fast on heavy sites and never makes the page load its files again.
import { isSensitiveInput, namesOf, TEXT_CONTROLS } from '@/lib/dom/private-fields';
import { elementsAt, isInside, matches, parentOf, shadowOf } from '@/lib/dom/shadow';
import { privateSuggestionLists } from '@/lib/dom/suggestions';
import { Holds, overlap, positionIn, type Hold } from './holds';
import { countsBackwards, furthest, type Pulls } from './pulls';
import type { Area, PrivateArea, RegionReport } from './mask-plan';
import { currentWarning, watchWarnings } from './warnings';

export type Selection = {
  element: Element;
  /** Part of the element the user drew, as fractions of its size. */
  fraction?: Area;
  anchorWidth: number;
  anchorHeight: number;
  scrollLeft: number;
  scrollTop: number;
  /** What an overlay lies on: covered too when the drawn part cannot be trusted. */
  card?: Element;
  /** What the user drew over: when it moves, the drawn part is wrong. */
  under?: Map<Element, Tracked>;
  /** How far content under the mask has grown past its first size, on each side. */
  grown?: { left: number; top: number; right: number; bottom: number };
};
type Tracked = {
  /** Its place inside the masked element when the mask was drawn. */
  place: Area;
  /** Elements around it that the drawn part covers completely: while these stay, changes inside them are covered. */
  within: Element[];
};

/** Points checked under a drawn mask are this close together (page pixels): no line of text fits between them. */
const CHECK_EVERY = { x: 24, y: 8 };

function placeInside(anchor: Area, element: Element): Area {
  const r = rectOf(element);
  return { x: r.x - anchor.x, y: r.y - anchor.y, width: r.width, height: r.height };
}

/** Whether a side of the box went elsewhere. A box that only grew keeps an edge or its centre. */
function wentAway(start: number, size: number, newStart: number, newSize: number): boolean {
  return [newStart - start, newStart + newSize - start - size, newStart + newSize / 2 - start - size / 2]
    .every((d) => Math.abs(d) >= 1);
}

const samePlace = (a: Area, b: Area) =>
  [a.x - b.x, a.y - b.y, a.width - b.width, a.height - b.height].every((d) => Math.abs(d) < 1);

/** Whether a box lies in another, give or take a pixel. */
const liesIn = (box: Area, outer: Area) =>
  box.x > outer.x - 1 && box.y > outer.y - 1 &&
  box.x + box.width < outer.x + outer.width + 1 && box.y + box.height < outer.y + outer.height + 1;

const positionOf = (element: Element) => positionIn(getComputedStyle(element));

/** Whether a box cuts off everything that sticks out of it, including this element that is, or was, inside it. */
function cutsOff(holder: Element, element: Element): boolean {
  const { overflowX, overflowY } = getComputedStyle(holder);
  if ([overflowX, overflowY].some((overflow) => !overflow || overflow === 'visible')) return false;
  if (element.isConnected && !isInside(element, holder)) return false;
  // An absolute box is cut off only from the nearest positioned box outwards.
  let escapes = false;
  for (let at: Node | null = element; at && at !== holder; at = parentOf(at)) {
    if (!(at instanceof Element)) continue;
    const position = positionOf(at);
    if (position === 'fixed') return false;
    if (position !== 'static') escapes = position === 'absolute';
  }
  return !escapes || positionOf(holder) !== 'static';
}

/** The part of the element to cover, or undefined when what was drawn over may be elsewhere now. */
function drawnPart(selection: Selection, rect: Area, doc: Document): Area | undefined {
  const { fraction: f, under = new Map<Element, Tracked>() } = selection;
  if (!f) return undefined;
  const drawn = { x: rect.x + f.x * rect.width, y: rect.y + f.y * rect.height, width: f.width * rect.width, height: f.height * rect.height };
  const places = new Map([...under.keys()].map((element) => [element, placeInside(rect, element)]));
  const stays = (element: Element) => element.isConnected && samePlace(under.get(element)!.place, places.get(element)!);
  const contents = new Map<Element, Area>();
  const contentsOf = (holder: Element) => {
    const area = contents.get(holder) ?? contentsBox(holder, doc) ?? rectOf(holder);
    contents.set(holder, area);
    return area;
  };
  const grown = (selection.grown ??= { left: 0, top: 0, right: 0, bottom: 0 });
  for (const [element, { place, within }] of under) {
    if (stays(element)) continue;
    const now = places.get(element)!;
    const shown = element.isConnected && (now.width || now.height);
    // What a covered box holds may change, as long as it does not show outside the mask.
    const holders = within.filter(stays);
    if (holders.some((holder) => cutsOff(holder, element))) continue;
    if (holders[0] && liesIn(shown ? rectOf(element) : contentsOf(holders[0]), drawn)) continue;
    if (!element.isConnected) return undefined;
    if (wentAway(place.x, place.width, now.x, now.width) || wentAway(place.y, place.height, now.y, now.height)) return undefined;
    // Text can be aligned to either side, so it can follow the edge that moved, also inwards.
    const startX = now.x - place.x, endX = startX + now.width - place.width;
    const startY = now.y - place.y, endY = startY + now.height - place.height;
    grown.left = Math.max(grown.left, -startX, -endX);
    grown.right = Math.max(grown.right, startX, endX);
    grown.top = Math.max(grown.top, -startY, -endY);
    grown.bottom = Math.max(grown.bottom, startY, endY);
  }
  return {
    x: drawn.x - grown.left,
    y: drawn.y - grown.top,
    width: drawn.width + grown.left + grown.right,
    height: drawn.height + grown.top + grown.bottom,
  };
}

/**
 * How far the content of the masked element was scrolled since the mask was
 * drawn. Undefined when it cannot be told what that did to the drawn part.
 */
function scrolledBy({ element, scrollLeft, scrollTop, under }: Selection, doc: Document): { x: number; y: number } | undefined {
  // The page itself moves with everything on it.
  const x = element === doc.scrollingElement ? 0 : element.scrollLeft - scrollLeft;
  const y = element === doc.scrollingElement ? 0 : element.scrollTop - scrollTop;
  if (!x && !y) return { x, y };
  const followed = !hasOwnText(element) && [...(under?.keys() ?? [])].some((part) => part !== element && isInside(part, element));
  return followed ? { x, y } : undefined;
}

/** Everything the drawn part can stand for: the element, the card it lies on, and what was drawn over. */
function wholeSelection({ element, card, under }: Selection, doc: Document): Area | undefined {
  return [element, ...(card ? [card] : []), ...(under?.keys() ?? [])]
    .filter((part) => part.isConnected)
    // Text can stick out of its own box.
    .reduce<Area | undefined>((area, part) => join(join(area, rectOf(part)), under?.has(part) ? textBox(part, doc) : EMPTY), undefined);
}

type Drawn = { left: number; top: number; right: number; bottom: number };

/** Everything inside an element, also in its components. */
function* descendants(root: Element | ShadowRoot): Generator<Element> {
  for (const element of root instanceof Element ? [root, ...root.querySelectorAll('*')] : root.querySelectorAll('*')) {
    if (element !== root) yield element;
    const shadow = shadowOf(element);
    if (shadow) yield* descendants(shadow);
  }
}

const hasOwnText = (element: Element) =>
  [...element.childNodes].some((node) => node instanceof Text && !!node.data.trim());

/** The card around an element that is laid over it, such as a link over a whole card. */
function cardAround(element: Element): Element | undefined {
  if (positionOf(element) !== 'absolute') return undefined;
  for (let at = parentOf(element); at; at = parentOf(at)) {
    if (at instanceof Element && positionOf(at) !== 'static') return at;
  }
  return element.ownerDocument.body;
}

/** A mask over `element`, or over the rectangle the user drew on it. */
export function selectionOf(doc: Document, element: Element, drawn?: Drawn): Selection {
  const anchor = rectOf(element);
  const selection: Selection = {
    element,
    anchorWidth: anchor.width,
    anchorHeight: anchor.height,
    scrollLeft: element.scrollLeft,
    scrollTop: element.scrollTop,
  };
  if (!drawn || !anchor.width || !anchor.height) return selection;
  selection.fraction = {
    x: (drawn.left - anchor.x) / anchor.width,
    y: (drawn.top - anchor.y) / anchor.height,
    width: (drawn.right - drawn.left) / anchor.width,
    height: (drawn.bottom - drawn.top) / anchor.height,
  };
  const holds = new Holds(doc, rectOf);
  const touches = (hit: Element) => {
    // A row that its list cuts off here is not what the user drew over.
    const { clip } = holds.of(hit);
    const r = clip ? overlap(rectOf(hit), clip) : rectOf(hit);
    return r.width > 0 && r.height > 0 && r.x < drawn.right && r.y < drawn.bottom && r.x + r.width > drawn.left && r.y + r.height > drawn.top;
  };
  const hits = new Set([...descendants(element)].filter(touches));
  if (!hits.size) {
    // Nothing of its own there: the user drew over what lies behind it.
    selection.card = cardAround(element);
    for (const hit of selection.card ? descendants(selection.card) : []) {
      if (!isInside(element, hit) && touches(hit)) hits.add(hit);
    }
  }
  // Layers on top of the element, and other text the user sees through it.
  // A plain background behind it can stay in place while the element scrolls.
  const width = drawn.right - drawn.left, height = drawn.bottom - drawn.top;
  const columns = Math.max(4, Math.ceil(width / CHECK_EVERY.x)), rows = Math.max(4, Math.ceil(height / CHECK_EVERY.y));
  for (let row = 0; row <= rows; row++) for (let column = 0; column <= columns; column++) {
    const at = elementsAt(doc, drawn.left + (width * column) / columns, drawn.top + (height * row) / rows);
    const depth = at.indexOf(element);
    at.forEach((hit, level) => {
      if (!hits.has(hit) && !isInside(element, hit) && (level < depth || hasOwnText(hit))) hits.add(hit);
    });
  }
  selection.under = new Map();
  const covered = new Set([...hits].filter((hit) => {
    const r = rectOf(hit);
    return r.x >= drawn.left && r.y >= drawn.top && r.x + r.width <= drawn.right && r.y + r.height <= drawn.bottom;
  }));
  for (const hit of hits) {
    const within: Element[] = [];
    for (let at = parentOf(hit); at; at = parentOf(at)) if (at instanceof Element && covered.has(at)) within.push(at);
    selection.under.set(hit, { place: placeInside(anchor, hit), within });
  }
  return selection;
}

/** The elements whose text a mask hides: all of the element, or what the user drew over. */
export function maskedParts({ element, under }: Selection): Element[] {
  const parts = [...(under ?? [])];
  // Without a part that was there, something else can be in its place.
  if (!parts.length || parts.some(([part]) => !part.isConnected)) return [element];
  return [...new Set(parts.flatMap(([part, { within }]) => (hasOwnText(part) || !part.childElementCount ? [part, ...within] : within)))];
}

const opaque = '[data-sr-redact],iframe,frame,object,embed,canvas,video';
const candidates = `input,${TEXT_CONTROLS},${opaque}`;

/** The same rule decides what is covered in video and hidden in text. */
export function isSensitiveElement(element: Element, labels?: Iterable<Element>): boolean {
  return matches(element, opaque) || isSensitiveInput(element, labels);
}

function rectOf(element: Element): Area {
  const r = element.getBoundingClientRect();
  const area = { x: r.left, y: r.top, width: r.width, height: r.height };
  if (![area.x, area.y, area.width, area.height].every(Number.isFinite)) throw Error('Invalid mask bounds');
  return area;
}

/** Smallest box around two boxes; an empty box adds nothing. */
function join(a: Area | undefined, b: Area): Area | undefined {
  if (!(b.width > 0 && b.height > 0)) return a;
  if (!a) return b;
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

const EMPTY: Area = { x: 0, y: 0, width: 0, height: 0 };

/** Box around the content of an element. Text directly inside it has no element box. */
function textBox(root: Node, doc: Document): Area {
  const range = doc.createRange();
  range.selectNodeContents(root);
  if (typeof range.getBoundingClientRect !== 'function') return EMPTY;
  const r = range.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

/** Box around everything drawn inside an element or shadow root, including nested shadow roots. */
function contentsBox(root: Element | ShadowRoot, doc: Document): Area | undefined {
  let area: Area | undefined;
  const add = (box: Area | undefined) => {
    if (box) area = join(area, box);
  };
  add(textBox(root, doc));
  for (const element of [root, ...root.querySelectorAll('*')]) {
    if (!(element instanceof Element)) continue;
    if (element !== root) add(rectOf(element));
    const shadow = shadowOf(element);
    if (shadow) add(contentsBox(shadow, doc));
  }
  return area;
}

/** Whether what an element holds can be drawn outside its own box. */
function showsContentsOutside(element: Element): boolean {
  if (matches(element, '[data-sr-redact]')) return true;
  // A styled select draws its choices in the page; a list box scrolls them.
  if (element instanceof HTMLSelectElement) return !element.multiple && element.size <= 1;
  if (!matches(element, '[contenteditable]')) return false;
  const { overflowX, overflowY } = getComputedStyle(element);
  return [overflowX, overflowY].some((overflow) => !overflow || overflow === 'visible');
}

/**
 * Box that covers a private element. A region marked by the site also covers
 * everything inside it: content can stick out of the marked element, or the
 * element can have no box of its own (display: contents).
 */
function privateBox(element: Element, doc: Document, withContents: boolean): Area | undefined {
  const area = join(undefined, rectOf(element));
  const contents = withContents ? contentsBox(element, doc) : undefined;
  return contents ? join(area, contents) : area;
}

/** A box the page keeps but does not draw, such as a closed sign-in form. */
function isNotDrawn(element: Element): boolean {
  // Only for controls: a hidden region can hold content that is visible.
  if (!matches(element, 'input,textarea,select') || matches(element, '[data-sr-redact]')) return false;
  // A box for a code can be see-through itself, over digits that the page draws.
  return element.checkVisibility?.({ visibilityProperty: true }) === false ||
    element.parentElement?.checkVisibility?.({ opacityProperty: true }) === false;
}

/** Numbers for parts of the page, so that reports can be compared. */
const ids = new WeakMap<object, number>();
let lastId = 0;
function idOf(part: object): number {
  const id = ids.get(part) ?? ++lastId;
  ids.set(part, id);
  return id;
}

type Transitioning = { activeViewTransition?: object | null };

/** Elements around the private fields of the last report. A field can leave the page before its old picture does. */
const surroundings = new WeakMap<Document, WeakRef<Element>[]>();

function rememberSurroundings(doc: Document, fields: Iterable<Element>): void {
  if (!('activeViewTransition' in Element.prototype)) return;
  const around = new Set<Element>();
  for (const field of fields) {
    for (let at: Node | null = field; at; at = parentOf(at)) {
      if (!(at instanceof Element)) continue;
      if (around.has(at)) break;
      around.add(at);
    }
  }
  surroundings.set(doc, [...around].map((element) => new WeakRef(element)));
}

/** Whether Chrome is painting a picture of the page, or a part of it, as it was before a change. */
function inViewTransition(doc: Document): boolean {
  if ((doc as Transitioning).activeViewTransition) return true;
  if (surroundings.get(doc)?.some((ref) => (ref.deref() as Transitioning | undefined)?.activeViewTransition)) return true;
  return !!doc.getAnimations?.().some(({ effect }) =>
    (effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition'));
}

// Only membership is cached. Rectangles, zoom and manual selections are read
// from the live page for each report.
const CACHE_LIFETIME_MS = 5_000;
/** Judging the fields again and again takes at most one part in this many of the page's time. */
const JUDGING_SHARE = 20;
const caches = new WeakMap<Document, RegionCache>();
const listeners = new WeakMap<Document, () => void>();

/**
 * Calls `note` when a script has added or removed private fields, before Chrome
 * can draw that. Only a report made there says which are new (`PrivateArea.added`).
 */
export function whenFieldsChange(doc: Document, note: () => void): void {
  listeners.set(doc, note);
}

const watchedChanges: MutationObserverInit = {
  subtree: true,
  childList: true,
  characterData: true,
  attributes: true,
  attributeFilter: [
    'type', 'name', 'id', 'for', 'placeholder', 'autocomplete', 'aria-label',
    'contenteditable', 'data-sr-redact', 'aria-labelledby', 'maxlength',
  ],
};

// Attaching a shadow root to an existing host produces no mutation record.
// Keep references to eligible hosts so late roots are checked before capture.
const hostTags = new Set([
  'article', 'aside', 'blockquote', 'body', 'div', 'footer', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p', 'section', 'span',
]);

/** Sealed components that were looked into before. */
const knownComponents = new WeakSet<ShadowRoot>();
/** When a private field was last found in one that was not known. The page may have shown it for a while. */
const foundAt = new WeakMap<Document, number>();

class RegionCache {
  private readonly fields = new Set<Element>();
  private readonly labels = new Set<HTMLLabelElement>();
  private readonly hosts = new Set<HTMLElement>();
  private sensitive = new Set<Element>();
  /** A field, its label or its name changed: the fields must be judged again. */
  private stale = true;
  /** Something else changed, which can give a field a name too. On a big page that waits a moment. */
  private doubtful = false;
  private judged = { at: 0, took: 0 };
  /** Added by scripts since the last look. This runs before anything is drawn, so no picture shows them yet. */
  private added = new Set<Element>();
  /** Whether scripts removed a private field since the last look. */
  private removed = false;
  /** What gives a field its name without being a label of it. */
  private names = new WeakSet<Element>();
  private readonly observer = new MutationObserver(changes => {
    try {
      this.update(changes);
      if (this.added.size && this.stale) this.judge();
      // One maxlength change can turn an entire row into a code. Report before
      // paint, keeping the existing boxes distinct from newly inserted nodes.
      const codeChanged = changes.some((change) => change.attributeName === 'maxlength');
      if (this.removed || codeChanged || [...this.added].some((element) => this.sensitive.has(element))) listeners.get(this.doc)?.();
      this.added.clear();
      this.removed = false;
    } catch {
      // Never serve a partially updated index. Rebuild on the next request.
      clearRegionCache(this.doc);
    }
  });

  // The next request after this time rebuilds it. Without one, it ends by itself:
  // an interruption can prevent the stop message.
  readonly expires = performance.now() + CACHE_LIFETIME_MS;
  private readonly timer = setTimeout(() => clearRegionCache(this.doc), 2 * CACHE_LIFETIME_MS);

  constructor(private readonly doc: Document) {}

  disconnect(): void {
    this.observer.disconnect();
    clearTimeout(this.timer);
  }

  private watchRoot(root: Document | ShadowRoot): void {
    this.observer.observe(root, watchedChanges);
    watchWarnings(root);
    const before = this.fields.size;
    for (const element of root.querySelectorAll('*')) this.add(element);
    if (!(root instanceof ShadowRoot) || root.mode !== 'closed' || knownComponents.has(root)) return;
    knownComponents.add(root);
    if (this.fields.size > before) foundAt.set(this.doc, Date.now());
  }

  private add(element: Element): void {
    const candidate = matches(element, candidates);
    if (candidate) {
      this.fields.add(element);
      this.added.add(element);
    }
    if (element instanceof HTMLLabelElement) this.labels.add(element);
    // An element with an id can be what a field says is its label.
    if (candidate || element instanceof HTMLLabelElement || element.hasAttribute('id')) this.stale = true;
    const shadow = shadowOf(element);
    if (shadow) {
      this.watchRoot(shadow);
    } else if (element instanceof HTMLElement &&
        (hostTags.has(element.localName) || element.localName.includes('-'))) {
      this.hosts.add(element);
      if (shadow === undefined && element.localName.includes('-')) this.stale = true;
    }
  }

  private update(changes: MutationRecord[]): void {
    let removed = false;
    for (const change of changes) {
      const target = change.target;
      if (change.type !== 'attributes') this.doubtful = true;
      if (change.type === 'attributes' && target instanceof Element && target.isConnected) {
        const before = this.fields.delete(target);
        if (matches(target, candidates)) this.fields.add(target);
        if (before || this.fields.has(target) || target instanceof HTMLLabelElement || change.attributeName === 'id') this.stale = true;
      }
      if (change.type === 'childList') {
        for (const node of change.addedNodes) {
          if (!(node instanceof Element) || !node.isConnected || node.ownerDocument !== this.doc) continue;
          this.add(node);
          for (const child of node.querySelectorAll('*')) this.add(child);
        }
        for (const node of change.removedNodes) {
          if (node instanceof Element) removed = true;
        }
      }
      // A text edit in an external label can reclassify a different element.
      let parent = target instanceof Element ? target : target.parentElement;
      while (!this.stale && parent) {
        this.stale = parent instanceof HTMLLabelElement || this.names.has(parent);
        parent = parent.parentElement;
      }
    }
    if (removed) {
      const gone = (el: Element) => !el.isConnected || el.ownerDocument !== this.doc;
      for (const el of this.fields) {
        if (!gone(el)) continue;
        this.fields.delete(el);
        const known = this.sensitive.delete(el);
        this.removed ||= known || isSensitiveElement(el);
      }
      for (const el of this.labels) if (gone(el)) this.stale = this.labels.delete(el);
      for (const el of this.hosts) if (gone(el)) this.hosts.delete(el);
    }
  }

  /** Decides which fields are private. */
  private judge(): void {
    const at = performance.now();
    // Asking each field for its labels takes long on a page with many fields.
    const labels = new Map<Element, Element[]>();
    for (const label of this.labels) {
      const { control } = label;
      if (control) labels.set(control, [...(labels.get(control) ?? []), label]);
    }
    this.sensitive = new Set();
    this.names = new WeakSet();
    for (const field of this.fields) {
      const own = labels.get(field) ?? [];
      if (isSensitiveElement(field, own)) this.sensitive.add(field);
      for (const name of namesOf(field, own)) this.names.add(name);
    }
    // Conservatively cover custom elements when closed roots are inaccessible.
    for (const host of this.hosts) {
      if (host.localName.includes('-') && shadowOf(host) === undefined) this.sensitive.add(host);
    }
    this.stale = this.doubtful = false;
    this.judged = { at, took: performance.now() - at };
  }

  /** `quick`: does not search known elements for sealed components, which takes long on a page with many elements. */
  read(initial: boolean, quick: boolean): { fields: Set<Element>; added: Set<Element> } {
    let added = new Set<Element>();
    if (initial) {
      this.watchRoot(this.doc);
    } else {
      // A request can arrive before the mutation callback runs.
      this.update(this.observer.takeRecords());
      added = this.added;
      // What a search finds may have been there for a while.
      this.added = new Set();
      for (const host of this.hosts) {
        const shadow = quick ? host.shadowRoot : shadowOf(host);
        if (!shadow) continue;
        this.hosts.delete(host);
        this.watchRoot(shadow);
        this.stale = true;
      }
    }
    this.added = new Set();
    this.removed = false;
    const { at, took } = this.judged;
    if (this.stale || (this.doubtful && performance.now() - at >= JUDGING_SHARE * took)) this.judge();
    return { fields: this.sensitive, added };
  }
}

export function clearRegionCache(doc: Document): void {
  caches.get(doc)?.disconnect();
  caches.delete(doc);
}

function privateElements(doc: Document, quick: boolean): ReturnType<RegionCache['read']> {
  const cache = caches.get(doc);
  try {
    if (cache && performance.now() < cache.expires) return cache.read(false, quick);
    // A new list does not know what was just added.
    const added = cache?.read(false, true).added;
    cache?.disconnect();
    const fresh = new RegionCache(doc);
    caches.set(doc, fresh);
    const all = fresh.read(true, quick);
    return added ? { ...all, added } : all;
  } catch (error) {
    clearRegionCache(doc);
    throw error;
  }
}

/**
 * How far the visible part is from the top left corner of the whole page. A
 * page that starts at its right or bottom edge is counted from there, in
 * negative numbers; Chrome's pictures are not.
 */
function scrollOf(doc: Document, view: Window): { x: number; y: number } {
  const visual = view.visualViewport;
  let x = visual?.pageLeft ?? view.scrollX, y = visual?.pageTop ?? view.scrollY;
  const root = doc.scrollingElement ?? doc.documentElement;
  const backwards = countsBackwards(getComputedStyle(doc.body ?? root));
  if (backwards.x) x += root.scrollWidth - root.clientWidth;
  if (backwards.y) y += root.scrollHeight - root.clientHeight;
  return { x, y };
}

/**
 * `pulls`: follows the wheel, to cover content that is pulled past the end of its box.
 * `quick`: only measures. A sealed component that a script added to an element
 * meanwhile is not found, so a picture still needs a full report from after it.
 */
export function collectRegions(doc: Document, selections: readonly Selection[], pulls?: Pulls, quick = false): RegionReport {
  const view = doc.defaultView ?? window;
  const viewport = { width: view.innerWidth, height: view.innerHeight };
  // The old picture can show private fields that have already left the page.
  if (inViewTransition(doc)) throw new ViewTransition('View transition in progress');
  const areas: PrivateArea[] = [];
  const holds = new Holds(doc, rectOf, pulls);
  const add = (id: number, area: Area | undefined, { pinned, clip, slip, scroller }: Hold, added = false, control = false) => {
    const motion = control && scroller && clip && !pinned ? pulls?.verticalWheel(scroller) : undefined;
    const wheel = motion && scroller ? { id: idOf(scroller), top: scroller.scrollTop, ...motion } : undefined;
    const moves = slip.left || slip.right || slip.up || slip.down;
    if (area) areas.push({ ...area, id, ...(wheel && { wheel }), ...(added && { added }), ...(pinned && { pinned }), ...(clip && { clip }), ...(moves && { slip }) });
  };
  const frameOf = (element: Element) => element.ownerDocument.defaultView?.frameElement;
  const warning = currentWarning(view, (field) => {
    const frame = frameOf(field), { clip } = holds.of(frame ?? field);
    let place = rectOf(field);
    if (frame) {
      const around = rectOf(frame);
      place = overlap({ ...place, x: around.x + frame.clientLeft + place.x, y: around.y + frame.clientTop + place.y }, around);
    }
    return clip ? overlap(place, clip) : place;
  });
  /** Adds the place of Chrome's warning to a private area with the field it is about. */
  const withWarning = (parts: readonly Element[], area: Area | undefined, hold: Hold): [Area | undefined, Hold] => {
    const about = warning && (frameOf(warning.field) ?? warning.field);
    if (!about || !parts.some((part) => isInside(about, part) || isInside(part, about))) return [area, hold];
    // Nothing on the page cuts it off, and it follows a scrolling page late.
    return [join(area, warning.area), { ...hold, pinned: true, clip: undefined }];
  };
  const lists = new Set<Element>();
  const { fields, added } = privateElements(doc, quick);
  rememberSurroundings(doc, fields);
  for (const element of fields) {
    if (!isNotDrawn(element)) {
      const withContents = showsContentsOutside(element);
      // A box can get its size later, such as an advertisement that is still loading.
      const area = privateBox(element, doc, withContents) ?? (element.getClientRects().length ? rectOf(element) : undefined);
      const hold = withContents ? holds.withContents(element, descendants(element)) : holds.of(element);
      add(idOf(element), ...withWarning([element], area, hold), added.has(element), matches(element, 'input,textarea'));
      const { contentDocument } = element as Partial<HTMLIFrameElement>;
      if (contentDocument) watchWarnings(contentDocument);
    }
    const typed = !matches(element, opaque) || isSensitiveInput(element);
    for (const list of privateSuggestionLists(element, typed)) lists.add(list);
  }
  // Options can stick out of their list, so cover everything inside it. One that scrolls shows them only in its own box.
  for (const list of lists) {
    const options = [...descendants(list)];
    const inside = holds.keepsIn(list, options);
    add(-idOf(list), privateBox(list, doc, !inside), inside ? holds.of(list) : holds.withContents(list, options));
  }
  for (const selection of selections) {
    const { element, card, under } = selection;
    // Without the element, only the card it lay on still shows where the private part is.
    if (!element.isConnected && !(card?.isConnected && join(undefined, rectOf(card)))) throw Error('Mask anchor unavailable');
    const rect = rectOf(element);
    // Reflow inside the element can move the drawn part, so cover all of it then.
    const stable =
      element.isConnected &&
      Math.abs(rect.width - selection.anchorWidth) < 1 &&
      Math.abs(rect.height - selection.anchorHeight) < 1;
    const scrolled = stable ? scrolledBy(selection, doc) : undefined;
    const part = scrolled && drawnPart(selection, { ...rect, x: rect.x - scrolled.x, y: rect.y - scrolled.y }, doc);
    const others = [...(card ? [card] : []), ...(under?.keys() ?? [])];
    // A part that scrolled inside the element shows only there.
    const own = part && (scrolled.x || scrolled.y) ? holds.inside(element) : undefined;
    const hold = holds.withContents(element, descendants(element), own);
    add(idOf(selection), ...withWarning(warning ? maskedParts(selection) : [], part || wholeSelection(selection, doc) || rect, {
      pinned: hold.pinned || others.some((other) => holds.of(other).pinned),
      slip: others.map((other) => holds.of(other).slip).reduce(furthest, hold.slip),
      // What was drawn over can be outside the box that the element is in.
      clip: element.isConnected && others.every((other) => isInside(other, element)) ? hold.clip : undefined,
    }));
  }
  const visual = view.visualViewport;
  const zoom = visual ? { scale: visual.scale, x: visual.offsetLeft, y: visual.offsetTop } : undefined;
  return {
    documentKey: '', viewport, zoom, scroll: scrollOf(doc, view), at: Date.now(), pixelRatio: view.devicePixelRatio,
    found: foundAt.get(doc), areas,
  };
}

/** Chrome shows a picture of the page as it was. It is over in a moment. */
export class ViewTransition extends Error {}
