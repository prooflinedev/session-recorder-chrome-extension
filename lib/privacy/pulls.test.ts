// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pulls } from './pulls';

// On a Mac, content pulled past the end of its scrolling box moves on a little
// and springs back. Chrome tells nobody, so masks have to cover that way too.

const NOTHING = { left: 0, right: 0, up: 0, down: 0 };

function box(style = 'overflow-x:auto;overflow-y:auto', parent: Element = document.body) {
  const element = document.createElement('div');
  element.style.cssText = style;
  parent.append(element);
  const size = { scrollWidth: 400, clientWidth: 400, scrollHeight: 1000, clientHeight: 400, scrollTop: 0, scrollLeft: 0 };
  for (const name of Object.keys(size) as (keyof typeof size)[])
    Object.defineProperty(element, name, { configurable: true, get: () => size[name], set: (value) => { size[name] = value; } });
  const inner = element.appendChild(document.createElement('p'));
  const wheel = (deltaY: number, deltaX = 0, init: WheelEventInit = {}) =>
    inner.dispatchEvent(new WheelEvent('wheel', { deltaY, deltaX, bubbles: true, composed: true, ...init }));
  const touch = (type: string, ...at: number[]) =>
    inner.dispatchEvent(Object.assign(new Event(type, { bubbles: true, composed: true }), {
      touches: at.map((clientY, identifier) => ({ identifier, clientX: 0, clientY })),
    }));
  return { element, size, wheel, touch };
}

describe('content pulled past the end of its box', () => {
  let pulls: Pulls;
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
    document.body.innerHTML = '';
    pulls = new Pulls();
    pulls.watch(window);
  });
  afterEach(() => {
    pulls.unwatch();
    vi.useRealTimers();
  });
  const pass = (ms: number) => vi.advanceTimersByTime(ms);

  it('does not combine wheel travel from two different lists between reports', () => {
    const a = box().element, b = box().element;
    // Exercise the listener directly. Events dispatched by scripts are always untrusted.
    let receive!: (event: WheelEvent) => void;
    pulls.unwatch();
    pulls.watch({ addEventListener(type: string, listener: typeof receive) {
      if (type === 'wheel') receive = listener;
    } } as unknown as Window);
    const tick = (target: Element) => receive(Object.setPrototypeOf({
      isTrusted: true, deltaMode: 0, deltaX: 0, deltaY: 16, shiftKey: false, ctrlKey: false,
      altKey: false, metaKey: false, defaultPrevented: false, composedPath: () => [target, document],
    }, WheelEvent.prototype));
    tick(a);
    tick(a);
    expect(pulls.verticalWheel(a)?.distance).toBe(32);
    tick(b);
    tick(a);
    expect(pulls.verticalWheel(a)).toBeUndefined();
    pass(250);
    tick(a);
    expect(pulls.verticalWheel(a)?.distance).toBe(16);
  });

  it('does not treat synthetic wheel input as evidence of native scrolling', () => {
    const { element, wheel } = box();
    wheel(16);
    wheel(16);
    wheel(16);
    expect(pulls.verticalWheel(element)).toBeUndefined();
  });

  it('stays where it is said to be while the box scrolls normally', () => {
    const { element, size, wheel } = box();
    size.scrollTop = 200;
    expect(pulls.of(element)).toEqual(NOTHING);
    wheel(40);
    size.scrollTop = 240;
    expect(pulls.of(element)).toEqual(NOTHING);
  });

  it('can be further up when pushed down at the bottom', () => {
    const { element, size, wheel } = box();
    size.scrollTop = 600;
    pulls.of(element);
    wheel(100);
    pass(16);
    wheel(60);
    // A twentieth of the way pushed, and more for a quick stroke: 9 pixels for each pixel a millisecond.
    const { up, ...rest } = pulls.of(element);
    expect(up).toBeGreaterThanOrEqual(160 / 20 + (9 * 100) / 17);
    expect(up).toBeLessThanOrEqual(180);
    expect(rest).toEqual({ left: 0, right: 0, down: 0 });
  });

  it('goes further for the same steps on a screen that is twice as quick', () => {
    const furthest = (ms: number) => {
      const { element, wheel } = box();
      pass(1000);
      wheel(-60);
      pass(ms);
      wheel(-60);
      return pulls.of(element).down;
    };
    expect(furthest(8)).toBeGreaterThanOrEqual((9 * 60) / 8);
    expect(furthest(8)).toBeGreaterThan(furthest(16) + 30);
  });

  it('can be pulled a long way, but not without end', () => {
    // Measured in Chrome: 4800 pixels pushed within a tenth of a second move it 238 pixels.
    const { element, wheel } = box();
    for (let i = 0; i < 6; i++, pass(16)) wheel(-800);
    expect(pulls.of(element).down).toBeGreaterThan(238);
    pass(2000);
    // A finger that rests keeps it there.
    expect(pulls.of(element).down).toBeGreaterThan(238);
    for (let i = 0; i < 60; i++, pass(16)) wheel(-800);
    expect(pulls.of(element).down).toBeLessThanOrEqual(400);
  });

  it('springs back within half a second', () => {
    const { element, wheel } = box();
    wheel(-100);
    const first = pulls.of(element).down;
    pass(500);
    expect(pulls.of(element).down).toBeLessThan(first / 2);
  });

  it('swings by the quickest step, also when slower ones follow', () => {
    const { element, wheel } = box();
    wheel(-200);
    pass(16);
    wheel(-5);
    expect(pulls.of(element).down).toBeGreaterThan((9 * 200) / 17);
    // The spring has come back meanwhile, however long the wheel runs on.
    for (let i = 0; i < 40; i++, pass(16)) wheel(-5);
    expect(pulls.of(element).down).toBeLessThan(80);
  });

  it('follows a finger on a touch screen, and what it sets flying', () => {
    const { element, size, touch } = box();
    touch('touchstart', 100);
    touch('touchmove', 100);
    touch('touchmove', 160);
    // Chrome tells about the pointer first, then about the touch.
    touch('pointermove');
    touch('touchmove', 220);
    // Windows moves it by up to a tenth of the box.
    expect(pulls.of(element).down).toBeGreaterThanOrEqual(20);
    expect(pulls.of(element).up).toBe(0);
    pass(1500);
    expect(pulls.of(element).down).toBeGreaterThanOrEqual(20);
    touch('touchend');
    expect(pulls.of(element)).toEqual(NOTHING);

    // Flung towards the end, which it reaches after the finger is gone.
    size.scrollTop = 300;
    pulls.of(element);
    touch('touchmove', 300);
    touch('touchmove', 240);
    touch('touchend');
    size.scrollTop = 400;
    pass(500);
    pulls.of(element);
    pass(16);
    size.scrollTop = 600;
    expect(pulls.of(element).up).toBeGreaterThan(50);
    pass(1500);
    expect(pulls.of(element)).toEqual(NOTHING);
  });

  it('does not take two fingers for a pull', () => {
    const { element, touch } = box();
    touch('pointermove');
    touch('touchmove', 100, 200);
    touch('touchmove', 160, 260);
    expect(pulls.of(element)).toEqual(NOTHING);
  });

  it('can be further down when pushed up at the top, and to the side in a wide box', () => {
    const { element, size, wheel } = box();
    wheel(-50);
    expect(pulls.of(element).down).toBeGreaterThan(30);
    size.scrollWidth = 900;
    wheel(0, -50);
    expect(pulls.of(element).right).toBeGreaterThan(30);
    size.scrollLeft = 500;
    pulls.of(element);
    wheel(0, 50);
    expect(pulls.of(element).left).toBeGreaterThan(30);
  });

  it('counts a stroke that reaches the end on the way', () => {
    const { element, size, wheel } = box();
    size.scrollTop = 500;
    pulls.of(element);
    for (let i = 0; i < 4; i++) wheel(80);
    size.scrollTop = 600;
    expect(pulls.of(element).up).toBeGreaterThanOrEqual(0.6 * 80);
  });

  it('expects the screen to be a step ahead of the page', () => {
    const { element, size, wheel } = box();
    size.scrollTop = 450;
    pulls.of(element);
    wheel(100);
    expect(pulls.of(element).up).toBeGreaterThan(0);
  });

  it('is back in its place a moment after the last push', () => {
    const { element, wheel } = box();
    wheel(-50);
    pulls.of(element);
    pass(100);
    expect(pulls.of(element).down).toBeGreaterThan(30);
    window.dispatchEvent(new Event('pointermove'));
    pass(1000);
    expect(pulls.of(element)).toEqual(NOTHING);
  });

  it('can be held out of its place by a finger that rests', () => {
    const { element, wheel } = box();
    for (let i = 0; i < 20; i++) wheel(-50);
    pulls.of(element);
    pass(8000);
    const { down } = pulls.of(element);
    expect(down).toBeGreaterThanOrEqual(1000 / 20);
    expect(down).toBeLessThan(70);
    // Moving the pointer or typing shows that the finger let go.
    document.body.dispatchEvent(new Event('keydown', { bubbles: true }));
    pass(1);
    expect(pulls.of(element)).toEqual(NOTHING);
  });

  it('is not held any more once Chrome says that the scrolling is over', () => {
    const { element, wheel } = box(), other = box();
    const over = (target: EventTarget) => target.dispatchEvent(new Event('scrollend', { bubbles: target === document }));
    for (const target of [element, document]) {
      for (let i = 0; i < 20; i++) wheel(-50);
      pulls.of(element);
      // Something else on the page has scrolled.
      over(other.element);
      pass(1500);
      expect(pulls.of(element).down).toBeGreaterThanOrEqual(1000 / 20);
      over(target);
      expect(pulls.of(element)).toEqual(NOTHING);
      // The next pull counts again.
      wheel(-50);
      pass(1500);
      expect(pulls.of(element).down).toBeGreaterThan(0);
      pass(11_000);
    }
  });

  it('still springs back when Chrome says so early', () => {
    const { element, wheel } = box();
    wheel(-100);
    pulls.of(element);
    element.dispatchEvent(new Event('scrollend'));
    expect(pulls.of(element).down).toBeGreaterThan(30);
  });

  it('leaves alone boxes that were not touched or cannot scroll', () => {
    const touched = box(), other = box(), fixed = box('overflow-x:hidden;overflow-y:hidden'), small = box();
    small.size.scrollHeight = 400;
    touched.wheel(-50);
    fixed.wheel(-50);
    small.wheel(-50);
    for (const { element } of [other, fixed, small]) expect(pulls.of(element)).toEqual(NOTHING);
    expect(pulls.of(touched.element).down).toBeGreaterThan(0);
  });

  it('includes the boxes around the one under the pointer', () => {
    const outer = box();
    const inner = box(undefined, outer.element);
    inner.wheel(-50);
    expect(pulls.of(outer.element).down).toBeGreaterThan(0);
  });

  it('knows which end is which in a right-to-left box', () => {
    const { element, size, wheel } = box('overflow-x:auto;overflow-y:auto;direction:rtl');
    size.scrollWidth = 900;
    // At the right end, where such a box starts.
    wheel(0, 50);
    expect(pulls.of(element).left).toBeGreaterThan(0);
    pass(11_000);
    expect(pulls.of(element)).toEqual(NOTHING);
    wheel(0, -50);
    size.scrollLeft = -50;
    expect(pulls.of(element)).toEqual(NOTHING);
  });

  it('does not expect a pull where the page switched it off', () => {
    const { element, wheel } = box('overflow-x:auto;overflow-y:auto;overscroll-behavior-y:none');
    wheel(-50);
    expect(pulls.of(element)).toEqual(NOTHING);
  });

  it('expects the most of a box that nobody knows', () => {
    const { wheel } = box();
    expect(pulls.unknown()).toEqual(NOTHING);
    wheel(50);
    expect(pulls.unknown().up).toBeGreaterThan(30);
    pass(11_000);
    expect(pulls.unknown()).toEqual(NOTHING);
  });

  it('does not take zooming for scrolling', () => {
    const { element, wheel } = box();
    wheel(-50, 0, { ctrlKey: true });
    expect(pulls.of(element)).toEqual(NOTHING);
  });

  // Measured in Chrome: such a box does not move by itself, it takes the whole page along.
  describe('the whole page', () => {
    const root = document.documentElement;
    afterEach(() => root.removeAttribute('style'));
    /** A box that scrolls sideways and is at one of its ends. */
    const wide = (scrollLeft = 500, ...rest: Parameters<typeof box>) => {
      const all = box(...rest);
      Object.assign(all.size, { scrollWidth: 900, scrollHeight: 400, scrollLeft });
      return all;
    };

    it('moves sideways with a box that is pulled past its end', () => {
      const { wheel } = wide();
      for (let i = 0; i < 10; i++, pass(16)) wheel(0, 60);
      const { left, ...rest } = pulls.page(root);
      expect(left).toBeGreaterThanOrEqual(600 / 20 + (9 * 60) / 16);
      expect(rest).toEqual({ right: 0, up: 0, down: 0 });
      pass(1500);
      // A finger that rests holds it there.
      expect(pulls.page(root).left).toBeGreaterThanOrEqual(600 / 20);
      window.dispatchEvent(new Event('pointermove'));
      expect(pulls.page(root)).toEqual(NOTHING);
    });

    it('stays in place while the box still scrolls, and when nothing under the pointer scrolls that way', () => {
      const { size, wheel } = wide(0);
      wheel(0, 60);
      size.scrollLeft = 60;
      expect(pulls.page(root)).toEqual(NOTHING);
      const tall = box();
      tall.wheel(0, 60);
      expect(pulls.page(root)).toEqual(NOTHING);
    });

    it('also moves with long text in an input, which does not say that it scrolls', () => {
      const input = document.createElement('input');
      document.body.append(input);
      for (const [name, value] of Object.entries({ scrollWidth: 900, clientWidth: 400, scrollLeft: 500 }))
        Object.defineProperty(input, name, { configurable: true, value });
      input.style.cssText = 'overflow-x:clip;overflow-y:clip';
      input.dispatchEvent(new WheelEvent('wheel', { deltaX: 60, bubbles: true }));
      expect(pulls.page(root).left).toBeGreaterThan(30);
    });

    it('moves further when several boxes are pulled one after the other', () => {
      for (const { wheel } of [wide(), wide()]) for (let i = 0; i < 20; i++, pass(16)) wheel(0, 60);
      expect(pulls.page(root).left).toBeGreaterThanOrEqual(2400 / 20 + (9 * 60) / 16);
    });

    it('counts a push once, however many boxes are under the pointer', () => {
      const pushed = (...boxes: ReturnType<typeof wide>[]) => {
        for (let i = 0; i < 5; i++, pass(16)) boxes.at(-1)!.wheel(0, 60);
        const slip = pulls.page(root);
        pass(11_000);
        expect(pulls.page(root)).toEqual(NOTHING);
        return slip;
      };
      const outer = wide();
      expect(pushed(outer, wide(500, undefined, outer.element))).toEqual(pushed(wide()));
      wide().wheel(0, 60);
      expect(pulls.page(root)).toEqual(pulls.page(root));
    });

    it('does not move up or down where that was switched off for the page', () => {
      const { wheel } = box();
      wheel(-50);
      expect(pulls.page(root).down).toBeGreaterThan(30);
      root.style.setProperty('overscroll-behavior-y', 'none');
      expect(pulls.page(root)).toEqual(NOTHING);
      wide().wheel(0, 60);
      expect(pulls.page(root).left).toBeGreaterThan(30);
      root.style.setProperty('overscroll-behavior-x', 'none');
      expect(pulls.page(root)).toEqual(NOTHING);
    });

    it('does not move sideways when a finger goes down and is only a little crooked', () => {
      const { wheel } = wide();
      root.style.setProperty('overscroll-behavior-y', 'none');
      for (let i = 0; i < 10; i++, pass(16)) wheel(60, 4);
      expect(pulls.page(root)).toEqual(NOTHING);
      wheel(60, 25);
      expect(pulls.page(root).left).toBeGreaterThan(10);
      pass(11_000);
      wheel(0, 60);
      pass(16);
      for (let i = 0; i < 40; i++, pass(16)) wheel(60, 4);
      pass(1500);
      expect(pulls.page(root).left).toBeGreaterThanOrEqual((60 + 40 * 4) / 5);
    });

    it('moves for all that is known when a component hides what is under the pointer', () => {
      const host = document.createElement('div');
      host.attachShadow({ mode: 'closed' }).innerHTML = '<p></p>';
      document.body.append(host);
      vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: () => ({ mode: 'closed' }) } });
      host.dispatchEvent(new WheelEvent('wheel', { deltaX: 60, bubbles: true, composed: true }));
      vi.unstubAllGlobals();
      expect(pulls.page(root).left).toBeGreaterThan(30);
    });

    it('notices that a box was brought to its end by something else', () => {
      const { size, wheel } = wide(0);
      wheel(0, 60);
      expect(pulls.page(root)).toEqual(NOTHING);
      pass(5000);
      size.scrollLeft = 500;
      wheel(0, 60);
      expect(pulls.page(root).left).toBeGreaterThan(30);
    });

    it('keeps its place in mind when the box is taken off the page', () => {
      const { element, wheel } = wide();
      wheel(0, 60);
      expect(pulls.page(root).left).toBeGreaterThan(30);
      element.remove();
      expect(pulls.page(root).left).toBeGreaterThan(30);
    });

    it('moves when content that a finger set flying arrives at the end', () => {
      const { size, touch } = box();
      size.scrollTop = 300;
      touch('touchmove', 300);
      touch('touchmove', 240);
      touch('touchend');
      pulls.page(root);
      size.scrollTop = 400;
      pass(500);
      expect(pulls.page(root)).toEqual(NOTHING);
      pass(16);
      size.scrollTop = 600;
      expect(pulls.page(root).up).toBeGreaterThan(50);
    });
  });

  it('stops listening', () => {
    const { element, wheel } = box();
    pulls.unwatch();
    wheel(-50);
    expect(pulls.of(element)).toEqual(NOTHING);
  });
});
