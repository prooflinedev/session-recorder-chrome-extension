// Content pulled past the end of its scrolling box moves on a little and springs
// back, on a Mac and on touch screens. The page is not told, and neither is
// anyone who takes its picture. So this follows the wheel and the finger, and
// tells how far each box may have been pulled. The numbers follow Chrome's own
// springs, with some room.
import { shadowOf } from '@/lib/dom/shadow';

/** How much further than it says something can be, in page pixels. */
export type Slip = { left: number; right: number; up: number; down: number };
export const NO_SLIP: Slip = { left: 0, right: 0, up: 0, down: 0 };

/** It has sprung back this long after the last push... */
const SPRING_MS = 1000;
/** ...unless a finger rests on the trackpad and holds it. Nobody does that for long. */
const HOLD_MS = 10_000;
/** On a Mac it moves by this share of the way pushed. */
const MAC = 1 / 20;
/** On Windows by more at first, but at most by a share of the box. */
const WINDOWS = { way: 1 / 5, box: 1 / 10 };
/** A quick stroke swings further: so many pixels for each pixel a millisecond... */
const SWING = 14;
/** ...and is mostly back this soon. */
const SWING_MS = 150;
/** Shortest and longest time between two steps of one stroke. */
const STEP_MS = { min: 8, max: 17 };
/** Content that a finger set flying can still arrive at the end this much later. */
const FLIGHT_MS = 5000;
const ROOM = 10;
/** It never moves further than this. */
const MOST = 400;
/** A box that was not looked at for this long can have been scrolled by anything. */
const FORGET_MS = 200;
const AXES = ['x', 'y'] as const;

/**
 * One turn of the wheel, or the same for a finger. `ms`: how long it took.
 * `free`: it also counts sideways. `past`: it pulled something past its end.
 */
type Turn = { turn: number; at: number; ms: number; x: number; y: number; free: boolean; path: EventTarget[]; past: { x: boolean; y: boolean } };
/** `way`: pixels pushed past the end. `speed`: of the quickest step, which was at `swungAt`. `turn`: the last one. */
type Push = { turn: number; at: number; way: number; speed: number; swungAt: number };
type Axis = { position: number; back?: Push; on?: Push };
/** `turn`, `at`: the last turn it knows about, and when it was last looked at. */
type Box = { turn: number; at: number; x: Axis; y: Axis };
type Room = { x: number; y: number };

/** Per side, the larger one. */
export const furthest = (a: Slip, b: Slip): Slip => ({
  left: Math.max(a.left, b.left), right: Math.max(a.right, b.right), up: Math.max(a.up, b.up), down: Math.max(a.down, b.down),
});

/** Whether an element counts its scrolling from the far side, in negative numbers. */
export function countsBackwards({ direction, writingMode }: CSSStyleDeclaration): { x: boolean; y: boolean } {
  const vertical = /^(vertical|sideways)-/.test(writingMode);
  const backwards = direction === 'rtl';
  return {
    x: vertical ? writingMode.endsWith('-rl') : backwards,
    y: vertical && backwards !== (writingMode === 'sideways-lr'),
  };
}

export class Pulls {
  private turns: Turn[] = [];
  private count = 0;
  private boxes = new WeakMap<Element, Box>();
  /** Stands for boxes nobody knows: every turn of the wheel may be past their end. */
  private full = newBox();
  /** The page with everything on it. */
  private whole = newBox();
  /** The last turn before the pointer or a key was used, a finger lifted, or the scrolling was over: it holds nothing any more. */
  private released = 0;
  // A wheel can fire scrollend after every tick. Only another input
  // invalidates the last wheel as evidence of how the list moved.
  private interrupted = 0;
  /** Last native event, so a later listener can still cancel it. */
  private wheel?: { event: WheelEvent; since: number; distance: number; path: EventTarget[] };
  private touched = Number.NEGATIVE_INFINITY;
  private view?: Window;
  private listening?: AbortController;

  watch(view: Window): void {
    if (this.listening) return;
    this.view = view;
    this.listening = new AbortController();
    const listen = <K extends keyof WindowEventMap>(types: K[], act: (event: WindowEventMap[K]) => void) => {
      for (const type of types) view.addEventListener(type, act, { capture: true, passive: true, signal: this.listening!.signal });
    };
    listen(['wheel'], (event) => {
      if (event.ctrlKey) this.interrupted = this.count;
      else this.add(event, event.deltaX, event.deltaY);
    });
    let finger: Touch | undefined;
    listen(['touchmove'], (event) => {
      const next = event.touches.length === 1 ? event.touches[0] : undefined;
      if (finger && next) this.add(event, finger.clientX - next.clientX, finger.clientY - next.clientY);
      finger = next;
      this.touched = Date.now();
    });
    listen(['touchend', 'touchcancel'], () => {
      finger = undefined;
      this.released = this.count;
    });
    listen(['touchstart'], () => { this.interrupted = this.count; });
    listen(['pointermove', 'pointerdown', 'keydown'], () => {
      this.released = this.interrupted = this.count;
    });
    // Comes when what was pulled is back in its place, if the same movement had scrolled it before.
    listen(['scrollend'], ({ target }) => {
      if (this.turns.at(-1)?.path.includes(target!)) this.released = this.count;
    });
  }

  unwatch(): void {
    this.listening?.abort();
    this.listening = undefined;
    this.turns = [];
    this.wheel = undefined;
    this.boxes = new WeakMap();
    this.full = newBox();
    this.whole = newBox();
  }

  private add(event: Event, x: number, y: number): void {
    const at = Date.now();
    const last = this.turns.at(-1);
    const ms = Math.min(STEP_MS.max, Math.max(STEP_MS.min, at - (last?.at ?? 0)));
    // Chrome leaves out what a finger going up or down strays sideways, unless the movement began sideways.
    const free = 3 * Math.abs(x) >= Math.abs(y) || (!!last?.free && at - last.at < SPRING_MS);
    const path = event.composedPath();
    const hidden = path.some(hidesParts);
    const turn = { turn: ++this.count, at, ms, x: free ? x : 0, y, free, path, past: { x: hidden, y: hidden } };
    const prior = this.wheel;
    this.wheel = undefined;
    if (event.isTrusted && event instanceof WheelEvent && event.deltaMode === 0 &&
        !x && y && !event.shiftKey && !event.altKey && !event.metaKey) {
      const continued = prior && !prior.event.defaultPrevented && last && last.turn > this.interrupted &&
        at - last.at <= FORGET_MS && Math.sign(y) === Math.sign(last.y);
      this.wheel = {
        event, since: continued ? prior.since : turn.turn,
        distance: (continued ? prior.distance : 0) + Math.abs(y),
        // A different list can pass under the pointer between measurements.
        // Only a scroller shared by every tick can claim the whole distance.
        path: continued ? prior.path.filter((target) => path.includes(target)) : path,
      };
    }
    this.turns = this.turns.filter((old) => at - old.at < SPRING_MS);
    this.turns.push(turn);
    for (const axis of AXES) push(this.full[axis], turn[axis], 0, turn);
  }

  /** Only a recent, native vertical pixel wheel over this box can confirm its movement. */
  verticalWheel(box: Element) {
    const turn = this.turns.at(-1);
    if (!turn || !this.wheel || this.wheel.event.defaultPrevented || turn.turn <= this.interrupted || Date.now() - turn.at > FORGET_MS ||
        !this.wheel.path.includes(box) || !turn.y) return;
    return { direction: Math.sign(turn.y), turn: turn.turn, since: this.wheel.since, distance: this.wheel.distance };
  }

  /** As far as content can be pulled whose box nobody knows. */
  unknown(now = Date.now()): Slip {
    return this.slipOf(this.full, this.window, now);
  }

  /**
   * How far the whole page can be from where it says it is. A box that is pulled
   * past its end takes the page along, with everything on it. `root`: the
   * element whose style says whether the page springs at all.
   */
  page(root: Element, now = Date.now()): Slip {
    const fresh = this.turns.filter(({ turn }) => turn > this.whole.turn);
    // What a finger set flying goes on without it.
    const moving = now - this.touched < FLIGHT_MS ? this.turns : fresh;
    for (const box of new Set(moving.flatMap(({ path }) => path))) if (box instanceof Element) this.of(box, now);
    for (const turn of fresh) for (const axis of AXES) if (turn.past[axis]) push(this.whole[axis], turn[axis], 0, turn);
    this.whole.turn = this.count;
    const style = getComputedStyle(root);
    const stays = (axis: 'x' | 'y') => style.getPropertyValue(`overscroll-behavior-${axis}`) === 'none';
    return {
      ...this.slipOf(this.whole, this.window, now),
      ...(stays('x') && { left: 0, right: 0 }),
      ...(stays('y') && { up: 0, down: 0 }),
    };
  }

  private get window(): Room {
    return { x: this.view?.innerWidth ?? 0, y: this.view?.innerHeight ?? 0 };
  }

  /** How far the content of a scrolling box can be from where the box says it is. */
  of(box: Element, now = Date.now()): Slip {
    const room = { x: box.scrollWidth - box.clientWidth, y: box.scrollHeight - box.clientHeight };
    if (room.x < 1 && room.y < 1) return NO_SLIP;
    const style = getComputedStyle(box);
    const root = box === box.ownerDocument.scrollingElement;
    // Long text in an input scrolls, whatever its style says.
    const input = box.localName === 'input';
    const roomIn = (overflow: string, spring: string, room: number) =>
      spring !== 'none' && (input || /auto|scroll/.test(overflow) || (root && !/hidden|clip/.test(overflow))) ? room : 0;
    const most = {
      x: roomIn(style.overflowX, style.getPropertyValue('overscroll-behavior-x'), room.x),
      y: roomIn(style.overflowY, style.getPropertyValue('overscroll-behavior-y'), room.y),
    };
    if (most.x < 1 && most.y < 1) return NO_SLIP;
    // The page takes its direction from its body.
    const backwards = countsBackwards(root && box.ownerDocument.body ? getComputedStyle(box.ownerDocument.body) : style);
    const position = { x: box.scrollLeft + (backwards.x ? most.x : 0), y: box.scrollTop + (backwards.y ? most.y : 0) };
    const known = this.boxes.get(box) ?? newBox();
    this.boxes.set(box, known);
    if (now - known.at > FORGET_MS) for (const axis of AXES) known[axis].position = position[axis];
    for (const turn of this.turns) {
      // A component that hides its parts only shows itself.
      if (turn.turn <= known.turn || !(turn.path.includes(box) || (turn.path[0] as Node).contains?.(box))) continue;
      for (const axis of AXES) if (most[axis] >= 1 && push(known[axis], turn[axis], most[axis], turn)) turn.past[axis] = true;
    }
    for (const axis of AXES) {
      if (now - this.touched < FLIGHT_MS && most[axis] >= 1) land([known[axis], this.whole[axis]], position[axis], most[axis], known.at, now);
      known[axis].position = position[axis];
    }
    known.turn = this.count;
    known.at = now;
    return this.slipOf(known, { x: box.clientWidth, y: box.clientHeight }, now);
  }

  private slipOf({ x, y }: Box, size: Room, now: number): Slip {
    const slip = (p: Push | undefined, length: number) => {
      if (!p || now - p.at >= HOLD_MS) return 0;
      const held = Math.max(p.way * MAC, Math.min(p.way * WINDOWS.way, length * WINDOWS.box));
      if (now - p.at >= SPRING_MS) return p.turn <= this.released ? 0 : Math.min(MOST, held);
      return Math.min(MOST, ROOM + held + SWING * speedNow(p, now));
    };
    return { left: slip(x.on, size.x), right: slip(x.back, size.x), up: slip(y.on, size.y), down: slip(y.back, size.y) };
  }
}

const newBox = (): Box => ({ turn: 0, at: 0, x: { position: 0 }, y: { position: 0 } });

/** Whether a component keeps to itself which of its parts is under the pointer. */
function hidesParts(target: EventTarget): boolean {
  if (!(target instanceof Element)) return false;
  const shadow = shadowOf(target);
  return shadow ? shadow.mode === 'closed' : shadow === undefined && target.localName.includes('-');
}

/** What is left of the quickest step. */
const speedNow = (p: Push, now: number) => p.speed * Math.min(1, Math.exp((SWING_MS - (now - p.swungAt)) / 100));

/** Follows one turn of the wheel: where the box would be, and how far past its end. Tells whether it was past. */
function push(axis: Axis, delta: number, most: number, { turn, at, ms }: Turn): boolean {
  if (!delta) return false;
  const step = Math.abs(delta);
  axis.position += delta;
  // The screen can be some steps ahead of the page.
  const past = (delta > 0 ? axis.position - most : -axis.position) + 3 * step;
  axis.position = Math.min(most, Math.max(0, axis.position));
  if (past > 0) hit(axis, delta > 0 ? 'on' : 'back', { turn, at, way: Math.min(past, step), speed: step / ms, swungAt: at });
  return past > 0;
}

/** A finger that let go leaves no turns, but its content can fly on to the end. That pulls the box and the page. */
function land(pulled: [box: Axis, page: Axis], position: number, most: number, before: number, at: number): void {
  const way = position - pulled[0].position;
  const arrived = way > 0 ? position >= most - 1 : position <= 1;
  const speed = Math.abs(way) / Math.max(STEP_MS.min, at - before);
  if (way && arrived) for (const axis of pulled) hit(axis, way > 0 ? 'on' : 'back', { turn: 0, at, way: 0, speed, swungAt: at });
}

function hit(axis: Axis, side: 'on' | 'back', push: Push): void {
  const last = axis[side];
  if (last && push.at - last.at < SPRING_MS) {
    push.way += last.way;
    if (speedNow(last, push.at) > push.speed) Object.assign(push, { speed: last.speed, swungAt: last.swungAt });
  }
  axis[side] = push;
}
