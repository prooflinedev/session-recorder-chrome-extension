// Tells how an element is held on the page: whether it can stay in place while
// the page scrolls, and which boxes cut it off. In doubt it can stay in place
// and nothing cuts it off: its mask is then larger, never too small.
import { matches, parentOf, shadowOf } from '@/lib/dom/shadow';
import type { Area } from './mask-plan';
import { furthest, NO_SLIP, type Pulls, type Slip } from './pulls';

export type Hold = {
  /** It is in a fixed or sticky part of the page, or nobody can tell. */
  pinned: boolean;
  /** Nothing of it shows outside this box. */
  clip?: Area;
  /** A single scrolling parent, used only while measuring this document. */
  scroller?: Element;
  /** How far it may have been pulled along with something that was pulled past its end. */
  slip: Slip;
};

/** An element without a box of its own (display: contents) has no position either, whatever its style says. */
export const positionIn = ({ display, position }: CSSStyleDeclaration) =>
  display === 'contents' ? 'static' : position || 'static';

/** Kinds of boxes that cut off their contents when `overflow` says so. */
const BOXES = new Set(['block', 'flow-root', 'list-item', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid']);
/** Their heading or content can be drawn over their own edge. */
const ODD_BOXES = 'fieldset,button';

/**
 * The element around this one where it is drawn: slotted content is inside the
 * slot. Undefined when a component does not show where that is.
 */
function drawnIn(element: Element): Element | null | undefined {
  if (element.assignedSlot) return element.assignedSlot;
  const parent = parentOf(element);
  if (parent instanceof ShadowRoot) return parent.host;
  if (!(parent instanceof Element)) return null;
  const shadow = shadowOf(parent);
  if (shadow || (shadow === undefined && parent.localName.includes('-'))) return undefined;
  return parent;
}

export function overlap(a: Area, b: Area): Area {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
  };
}

/** Remembers what it looked up, so it is only good for one measurement of the page. */
export class Holds {
  private readonly styles = new Map<Element, CSSStyleDeclaration>();
  private readonly known = new Map<Element, Hold>();
  /** The page itself can be pulled too, with everything on it. */
  private readonly page: Slip;

  constructor(private readonly doc: Document, private readonly rectOf: (element: Element) => Area, private readonly pulls?: Pulls) {
    this.page = pulls?.page(doc.documentElement) ?? NO_SLIP;
  }

  /** How the element's own box is held. */
  of(element: Element): Hold {
    let hold = this.known.get(element);
    if (!hold) this.known.set(element, (hold = this.find(element)));
    return hold;
  }

  /** How the contents of an element are held. */
  inside(element: Element): Hold {
    const outer = this.of(element);
    const pull = element === this.doc.scrollingElement ? undefined : this.pulls?.of(element);
    const slip = pull ? furthest(outer.slip, pull) : outer.slip;
    if (!this.cutsOff(element)) return { ...outer, slip };
    // The box can be pulled along inside the ones around it.
    const { left, right, up, down } = outer.slip;
    const { x, y, width, height } = this.rectOf(element);
    const box = { x: x - left, y: y - up, width: width + left + right, height: height + up + down };
    const scroller = !outer.clip && !outer.pinned && element.scrollHeight > element.clientHeight &&
      ['auto', 'scroll'].includes(this.styleOf(element).overflowY) ? element : undefined;
    return { ...outer, scroller, clip: outer.clip ? overlap(outer.clip, box) : box, slip };
  }

  /** How an element is held together with everything in it. `contents`: all elements it holds. */
  withContents(element: Element, contents: Iterable<Element>, hold = this.of(element)): Hold {
    return hold.clip && !matches(element, 'select') && this.holdsAll(element, contents) ? hold : { ...hold, clip: undefined };
  }

  /** Whether everything in an element shows only inside its own box, such as the options of a list that scrolls. */
  keepsIn(element: Element, contents: Iterable<Element>): boolean {
    return this.cutsOff(element) && this.holdsAll(element, contents);
  }

  /** Whether whatever cuts off an element also cuts off all it holds. */
  private holdsAll(element: Element, contents: Iterable<Element>): boolean {
    for (const inner of contents) if (matches(inner, 'select') || this.canLeave(inner, element)) return false;
    return true;
  }

  private find(element: Element): Hold {
    const position = this.positionOf(element);
    if (position === 'fixed' || this.isOnTop(element)) return { pinned: true, slip: this.page };
    let around = drawnIn(element);
    // An absolute box is held, and cut off, only from the nearest positioned box outwards.
    while (position === 'absolute' && around && this.positionOf(around) === 'static') around = drawnIn(around);
    if (around === undefined) return { pinned: true, slip: furthest(this.page, this.pulls?.unknown() ?? NO_SLIP) };
    const hold: Hold = around ? this.inside(around) : { pinned: false, slip: this.page };
    return position === 'sticky' ? { ...hold, pinned: true } : hold;
  }

  private styleOf(element: Element): CSSStyleDeclaration {
    let style = this.styles.get(element);
    if (!style) this.styles.set(element, (style = getComputedStyle(element)));
    return style;
  }

  private positionOf(element: Element): string {
    return positionIn(this.styleOf(element));
  }

  /** Whether something in an element can be drawn outside of the boxes that cut off this element. */
  private canLeave(inner: Element, element: Element): boolean {
    const position = this.positionOf(inner);
    if (position === 'fixed' || this.isOnTop(inner)) return true;
    if (position !== 'absolute') return false;
    // The nearest positioned box holds it.
    for (let around = drawnIn(inner); around; around = drawnIn(around)) {
      if (this.positionOf(around) !== 'static') return false;
      if (around === element) break;
    }
    return true;
  }

  /** Dialogs, popovers and full screen elements are drawn over the page, outside every box. */
  private isOnTop(element: Element): boolean {
    const overlay = this.styleOf(element).getPropertyValue('overlay');
    if (overlay) return overlay === 'auto';
    return matches(element, 'dialog,[popover]') || this.doc.fullscreenElement === element;
  }

  private cutsOff(element: Element): boolean {
    // The window takes over what the page itself says about scrolling.
    if (element === this.doc.body || element === this.doc.documentElement || matches(element, ODD_BOXES)) return false;
    const { display, overflowX, overflowY } = this.styleOf(element);
    return BOXES.has(display) && [overflowX, overflowY].every((o) => o === 'auto' || o === 'scroll' || o === 'hidden');
  }
}
