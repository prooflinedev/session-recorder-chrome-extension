import { describe, expect, it } from 'vitest';
import { planFrame, planMaskedFrame, RegionHistory, type FeedShot, type PrivateArea, type RegionReport } from './mask-plan';

// A real tab picture is only published when the page reported the same private
// regions immediately before and after the picture was taken. Anything else is
// treated as unknown geometry and becomes an opaque frame.

function report(overrides: Partial<RegionReport> = {}): RegionReport {
  return {
    documentKey: 'doc-1',
    viewport: { width: 1000, height: 500 },
    areas: [{ x: 100, y: 50, width: 200, height: 40 }],
    ...overrides,
  };
}
const image = { width: 1000, height: 500 };

describe('planning a masked frame from a real tab picture', () => {
  it('masks every reported area when geometry is stable', () => {
    const plan = planMaskedFrame({ before: report(), after: report(), image });
    expect(plan.kind).toBe('mask');
    if (plan.kind !== 'mask') return;
    expect(plan.rects).toHaveLength(1);
    const [r] = plan.rects;
    // Padding covers anti-aliasing and sub-pixel drift on every side.
    expect(r!.x).toBeLessThanOrEqual(100 - 2);
    expect(r!.y).toBeLessThanOrEqual(50 - 2);
    expect(r!.x + r!.width).toBeGreaterThanOrEqual(300 + 2);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(90 + 2);
  });

  it('publishes the picture unmasked only when the page has no private areas', () => {
    const plan = planMaskedFrame({ before: report({ areas: [] }), after: report({ areas: [] }), image });
    expect(plan).toMatchObject({ kind: 'mask', rects: [] });
  });

  it('scales page coordinates to picture pixels on high-density screens', () => {
    const plan = planMaskedFrame({
      before: report(),
      after: report(),
      image: { width: 2000, height: 1000 },
    });
    if (plan.kind !== 'mask') throw new Error('expected mask');
    const [r] = plan.rects;
    expect(r!.x).toBeLessThanOrEqual(200 - 4);
    expect(r!.x + r!.width).toBeGreaterThanOrEqual(600 + 4);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(180 + 4);
  });

  it('clamps masks that extend past the picture edges', () => {
    const edge = report({ areas: [{ x: -50, y: 480, width: 100, height: 100 }] });
    const plan = planMaskedFrame({ before: edge, after: edge, image });
    if (plan.kind !== 'mask') throw new Error('expected mask');
    const [r] = plan.rects;
    expect(r!.x).toBe(0);
    expect(r!.y + r!.height).toBe(500);
  });

  it('blacks out when the page did not report regions before or after the picture', () => {
    expect(planMaskedFrame({ before: undefined, after: report(), image }).kind).toBe('black');
    expect(planMaskedFrame({ before: report(), after: undefined, image }).kind).toBe('black');
  });

  it('covers both positions of a private area that moved a little during the picture (scrolling)', () => {
    // The picture was taken between the two reports, so the field was somewhere between them.
    const moved = report({ areas: [{ x: 100, y: 70, width: 200, height: 40 }] });
    const plan = planMaskedFrame({ before: report(), after: moved, image });
    if (plan.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(plan));
    const [r] = plan.rects;
    expect(r!.y).toBeLessThanOrEqual(50 - 2);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(110 + 2);
    expect(r!.x).toBeLessThanOrEqual(98);
    expect(r!.x + r!.width).toBeGreaterThanOrEqual(302);
  });

  it('blacks out when a private area jumped far during the picture', () => {
    const jumped = report({ areas: [{ x: 100, y: 400, width: 200, height: 40 }] });
    const plan = planMaskedFrame({ before: report(), after: jumped, image });
    expect(plan).toMatchObject({ kind: 'black', reason: 'Private region moved' });
  });

  it('blacks out when a private area changed size during the picture', () => {
    const grown = report({ areas: [{ x: 100, y: 50, width: 200, height: 140 }] });
    expect(planMaskedFrame({ before: report(), after: grown, image }).kind).toBe('black');
  });

  it('ignores private areas that stay far outside the visible page', () => {
    // Content loading below the screen moves fields nobody can see.
    const below = (y: number) => report({ areas: [report().areas[0]!, { x: 100, y, width: 200, height: 40 }] });
    const plan = planMaskedFrame({ before: below(5000), after: below(5600), image });
    if (plan.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(plan));
    expect(plan.rects).toHaveLength(1);
  });

  it('blacks out when a private area moves from outside into the visible page', () => {
    const entering = (y: number) => report({ areas: [{ x: 100, y, width: 200, height: 40 }] });
    expect(planMaskedFrame({ before: entering(900), after: entering(300), image }).kind).toBe('black');
  });

  it('blacks out when a private area crosses the viewport between two offscreen reports', () => {
    const at = (y: number) => report({ areas: [{ x: 100, y, width: 200, height: 40 }] });
    const plan = planMaskedFrame({ before: at(900), after: at(-400), image });
    expect(plan).toMatchObject({ kind: 'black', reason: 'Private region moved' });
  });

  it('gives a reason for every opaque frame', () => {
    const plans = [
      planMaskedFrame({ before: undefined, after: report(), image }),
      planMaskedFrame({ before: report(), after: report({ documentKey: 'x' }), image }),
      planMaskedFrame({ before: report(), after: report(), image: { width: 10, height: 90 } }),
    ];
    for (const plan of plans) expect(plan.kind === 'black' && plan.reason.length > 0).toBe(true);
  });

  it('blacks out when a private area appeared or disappeared during the picture', () => {
    const extra = report({ areas: [...report().areas, { x: 0, y: 0, width: 10, height: 10 }] });
    expect(planMaskedFrame({ before: report(), after: extra, image }).kind).toBe('black');
  });

  it('blacks out when the page navigated or reloaded during the picture', () => {
    expect(planMaskedFrame({ before: report(), after: report({ documentKey: 'doc-2' }), image }).kind).toBe('black');
  });

  it('blacks out when the window was resized during the picture', () => {
    const resized = report({ viewport: { width: 900, height: 500 } });
    expect(planMaskedFrame({ before: report(), after: resized, image }).kind).toBe('black');
  });

  it('blacks out when the picture shape does not match the page viewport', () => {
    // A picture of something else (another tab, a letterboxed stream) cannot be aligned.
    expect(planMaskedFrame({ before: report(), after: report(), image: { width: 1000, height: 700 } }).kind).toBe('black');
  });

  it('blacks out when manual masks belong to a different page than the one shown', () => {
    const plan = planMaskedFrame({ before: report(), after: report(), image, expectedDocumentKey: 'doc-old' });
    expect(plan.kind).toBe('black');
  });

  it('accepts manual masks that belong to the page shown', () => {
    const plan = planMaskedFrame({ before: report(), after: report(), image, expectedDocumentKey: 'doc-1' });
    expect(plan.kind).toBe('mask');
  });

  it('blacks out when the page reports invalid geometry', () => {
    const broken = report({ areas: [{ x: Number.NaN, y: 0, width: 10, height: 10 }] });
    expect(planMaskedFrame({ before: broken, after: broken, image }).kind).toBe('black');
  });
});

// Chrome's picture can be one paint behind the page: a field that just moved is
// reported at its new place, both before and after, while the picture still
// shows it at the old one. So the positions from a moment earlier count too.
describe('a picture that is older than the page reports', () => {
  const at = (y: number) => report({ areas: [{ x: 100, y, width: 200, height: 40 }] });

  it('also covers where a private area was a moment earlier', () => {
    const plan = planMaskedFrame({ earlier: [at(50)], before: at(140), after: at(140), image });
    if (plan.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(plan));
    const [r] = plan.rects;
    expect(r!.y).toBeLessThanOrEqual(48);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(182);
  });

  it('blacks out when a private area appeared since a moment earlier', () => {
    const plan = planMaskedFrame({ earlier: [report({ areas: [] })], before: at(50), after: at(50), image });
    expect(plan).toMatchObject({ kind: 'black', reason: 'Private regions changed' });
  });

  it('blacks out when the page was a different page a moment earlier', () => {
    const plan = planMaskedFrame({ earlier: [report({ documentKey: 'old' })], before: report(), after: report(), image });
    expect(plan).toMatchObject({ kind: 'black', reason: 'Page changed' });
  });

  it('blacks out when the window had another size a moment earlier', () => {
    const plan = planMaskedFrame({
      earlier: [report({ viewport: { width: 900, height: 500 } })],
      before: report(),
      after: report(),
      image,
    });
    expect(plan).toMatchObject({ kind: 'black', reason: 'Window resized' });
  });

  it('blacks out when a private area was far away a moment earlier', () => {
    expect(planMaskedFrame({ earlier: [at(400)], before: at(50), after: at(50), image }).kind).toBe('black');
  });
});

describe('a page that is scrolling', () => {
  // The screen scrolls before the page can report it, so the picture may show
  // a field further along its path than either report says.
  it('extends the mask past both ends of the path a private area travelled', () => {
    const at = (y: number) => report({ areas: [{ x: 100, y, width: 200, height: 40 }] });
    const plan = planMaskedFrame({ before: at(200), after: at(170), image });
    if (plan.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(plan));
    const [r] = plan.rects;
    expect(r!.y).toBeLessThanOrEqual(170 - 30);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(240 + 30);
    // It did not move sideways, so it is not widened.
    expect(r!.x).toBeGreaterThanOrEqual(96);
    expect(r!.x + r!.width).toBeLessThanOrEqual(304);
  });
});

// A fling can bring a field into the picture before any report has it there.
describe('a private area that is scrolling towards the visible page', () => {
  const at = (y: number, x = 100) => report({ areas: [{ x, y, width: 200, height: 20 }] });

  it.each([['above', -400, -180, 0, 40], ['below', 880, 660, 440, 500]])(
    'covers where it may already be when it comes from %s', (_side, from, to, top, bottom) => {
      const plan = planMaskedFrame({ before: at(from), after: at(to), image });
      if (plan.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(plan));
      expect(plan.rects).toHaveLength(1);
      expect(plan.rects[0]!.y).toBeLessThanOrEqual(top);
      expect(plan.rects[0]!.y + plan.rects[0]!.height).toBeGreaterThanOrEqual(bottom);
    });

  it('blacks out when it comes closer in one long jump', () => {
    expect(planMaskedFrame({ before: at(-1500), after: at(-200), image }).kind).toBe('black');
  });

  it('ignores a far field that jumps when content below the page collapses', () => {
    expect(planMaskedFrame({ before: at(5000), after: at(900), image })).toMatchObject({ kind: 'mask', rects: [] });
  });
});

describe('remembering earlier reports', () => {
  const now = 2000;
  function history(...entries: [ago: number, areas: RegionReport['areas']][]) {
    const kept = new RegionHistory();
    for (const [ago, areas] of entries) kept.add(report({ areas, frame: now - ago }), now - ago);
    return kept;
  }
  const field = report().areas;

  it('gives every report the picture could still show when they all agree', () => {
    expect(history([300, field], [180, field], [80, field]).settled(report(), now)).toMatchObject([report(), report()]);
  });

  it('is not settled when a private area came and went since the oldest one', () => {
    expect(history([160, []], [80, field]).settled(report({ areas: [] }), now)).toBeUndefined();
  });

  it('is not settled when the page changed since the last report', () => {
    expect(history([160, []], [80, []]).settled(report(), now)).toBeUndefined();
  });

  it('is not settled when nobody measured the page for a while, or not long enough', () => {
    expect(history([1900, field]).settled(report(), now)).toBeUndefined();
    expect(history([20, field]).settled(report(), now)).toBeUndefined();
    expect(history().settled(report(), now)).toBeUndefined();
  });
});

describe('a tab video picture with black bars', () => {
  const page = (width: number, height: number) =>
    report({ viewport: { width, height }, areas: [{ x: 100, y: 50, width: 200, height: 40 }] });

  it('cuts off bars above and below, and places masks inside the page part', () => {
    const plan = planFrame({ reports: [page(1400, 758), page(1400, 758)], image: { width: 2940, height: 1912 }, letterbox: true });
    if (plan.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(plan));
    // Page is drawn 2.1 times larger: 1592 pixels high, so 160 pixel bars.
    expect(plan.crop.x).toBeLessThanOrEqual(2);
    expect(Math.abs(plan.crop.y - 160)).toBeLessThanOrEqual(2);
    expect(Math.abs(plan.crop.height - 1592)).toBeLessThanOrEqual(4);
    const [r] = plan.rects;
    // Mask positions are measured inside the cut picture.
    expect(r!.x).toBeLessThanOrEqual(100 * 2.1 - 4);
    expect(r!.y).toBeLessThanOrEqual(50 * 2.1 - 4);
    expect(r!.x + r!.width).toBeGreaterThanOrEqual(300 * 2.1 + 4);
    // The cut removed about 2 pixels of page at the top along with the bar.
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(90 * 2.1 + 2);
    expect(r!.y + r!.height).toBeLessThan(120 * 2.1);
  });

  it('cuts off bars left and right', () => {
    const plan = planFrame({ reports: [page(900, 713), page(900, 713)], image: { width: 2940, height: 1912 }, letterbox: true });
    if (plan.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(plan));
    expect(Math.abs(plan.crop.x - 263)).toBeLessThanOrEqual(2);
    expect(plan.crop.y).toBeLessThanOrEqual(2);
  });

  it('keeps the whole picture when it already has the shape of the page', () => {
    const plan = planFrame({ reports: [page(1400, 758), page(1400, 758)], image: { width: 2800, height: 1516 }, letterbox: true });
    if (plan.kind !== 'mask') throw new Error('expected mask');
    expect(plan.crop).toEqual({ x: 0, y: 0, width: 2800, height: 1516 });
  });

  it('still refuses a screenshot whose shape does not match the page', () => {
    const plan = planFrame({ reports: [page(1400, 758), page(1400, 758)], image: { width: 2940, height: 1912 } });
    expect(plan).toMatchObject({ kind: 'black', reason: 'Picture does not match the page' });
  });
});

// Pinch-zoom shows only part of the page, enlarged. Fields are reported in
// page coordinates, so masks must follow the zoomed view.
describe('a pinch-zoomed page', () => {
  const zoomed = (zoom: RegionReport['zoom']) =>
    report({ zoom, areas: [{ x: 300, y: 150, width: 100, height: 40 }] });

  it('places masks where the zoomed picture shows the private area', () => {
    const view = { scale: 2, x: 100, y: 50 };
    const plan = planFrame({ reports: [zoomed(view), zoomed(view)], image });
    if (plan.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(plan));
    const [r] = plan.rects;
    expect(r!.x).toBeLessThanOrEqual(400 - 4);
    expect(r!.x).toBeGreaterThan(350);
    expect(r!.y).toBeLessThanOrEqual(200 - 4);
    expect(r!.x + r!.width).toBeGreaterThanOrEqual(600 + 4);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(280 + 4);
  });

  it('blacks out while the zoom or its position is changing', () => {
    const plan = planFrame({ reports: [zoomed({ scale: 2, x: 100, y: 50 }), zoomed({ scale: 2, x: 130, y: 50 })], image });
    expect(plan).toMatchObject({ kind: 'black', reason: 'Zoom changed' });
  });
});

describe('matching a video frame to the reports around it', () => {
  it('gives every report from just before the frame was captured until now', () => {
    const history = new RegionHistory();
    for (const [key, at] of [['a', 1000], ['b', 1200], ['c', 1400], ['d', 1600]] as const)
      history.add(report({ documentKey: key, frame: at }), at);
    // Captured at 1500: the picture may be as old as the page was at 1350.
    expect(history.since(1500)?.map((r) => r.documentKey)).toEqual(['b', 'c', 'd']);
  });

  it('goes further back for a frame that can be later, as far as it knows', () => {
    const history = new RegionHistory();
    for (const [key, at] of [['a', 1000], ['b', 1200], ['c', 1300], ['d', 1400]] as const)
      history.add(report({ documentKey: key, frame: at }), at);
    const keys = (at: number, lag: number) => history.since(at, undefined, lag)?.map((r) => r.documentKey);
    expect(keys(1400, 250)).toEqual(['a', 'b', 'c', 'd']);
    expect(keys(1400, 200)).toEqual(['b', 'c', 'd']);
    // Never less far than usual.
    expect(keys(1400, 80)).toEqual(['b', 'c', 'd']);
    expect(keys(1200, 250)).toEqual(['a', 'b', 'c', 'd']);
    expect(keys(1100, 250)).toBeUndefined();
  });

  it('has no answer when no report is older than the frame', () => {
    const history = new RegionHistory();
    history.add(report({ frame: 1450 }), 1450);
    expect(history.since(1500)).toBeUndefined();
  });

  describe('of a page that says when it draws', () => {
    /** Reports as [key, when it was measured, when the frame it was measured in began]. */
    function since(capturedAt: number, until: number | undefined, ...reports: [key: string, at: number, frame?: number][]) {
      const history = new RegionHistory();
      for (const [key, at, frame] of reports) history.add(report({ documentKey: key, frame }), at);
      return history.since(capturedAt, until)?.map((r) => r.documentKey);
    }

    it('counts a page as shown only once it was drawn', () => {
      // A script changed the page at 1200 and then kept it busy until 1700.
      expect(since(1600, undefined, ['old', 1000, 990], ['new', 1200], ['new', 1700, 1215])).toEqual(['old', 'new', 'new']);
      expect(since(1800, undefined, ['old', 1000, 990], ['new', 1200], ['new', 1700, 1215])).toEqual(['old', 'new', 'new']);
      expect(since(1850, undefined, ['old', 1000, 990], ['new', 1200], ['new', 1700, 1215])).toEqual(['new', 'new']);
    });

    it('does not know what is shown of a page that never drew', () => {
      expect(since(1600, undefined, ['hidden', 1000], ['hidden', 1500])).toBeUndefined();
    });

    it('goes on until a frame that began late enough, however late it was measured', () => {
      // Busy: the frame that ran at 1700 had begun before the picture was taken at 1600.
      expect(since(1600, 1640, ['a', 1400, 1390], ['b', 1650], ['c', 1700, 1590], ['d', 1710, 1705], ['e', 1730, 1725])).toEqual(['a', 'b', 'c', 'd']);
    });
  });
});

// Pictures from the debugger's live feed say exactly how far the page was
// scrolled when they were taken. A mask is placed for that position, so it sits
// on the private field while the page scrolls instead of stretching along its path.
describe('a live picture of a page that scrolls', () => {
  /** The page as reported at a scroll position: the field is 600 pixels down the page. */
  const at = (scroll: number, area: Partial<PrivateArea> = {}, more: Partial<RegionReport> = {}) =>
    report({ scroll: { x: 0, y: scroll }, areas: [{ x: 100, y: 600 - scroll, width: 200, height: 40, ...area }], ...more });
  const shot = (y: number, more: Partial<FeedShot> = {}): FeedShot =>
    ({ at: 0, scroll: { x: 0, y }, view: { width: 1000, height: 500 }, scale: 1, ...more });
  const rects = (reports: RegionReport[], picture: FeedShot, size = image) => {
    const plan = planFrame({ reports, image: size, shot: picture });
    if (plan.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(plan));
    return plan.rects.filter((r) => r.width > 0 && r.height > 0);
  };
  const covers = (list: { x: number; y: number; width: number; height: number }[], x: number, y: number) =>
    list.some((r) => r.x <= x && r.y <= y && r.x + r.width >= x + 200 && r.y + r.height >= y + 40);

  it('covers the field where this picture shows it, and little more', () => {
    // A fast scroll: the page moved 300 pixels between the reports around the picture.
    const [r, ...others] = rects([at(200), at(350), at(500)], shot(410));
    expect(others).toEqual([]);
    expect(r!.y).toBeLessThanOrEqual(190 - 2);
    expect(r!.y).toBeGreaterThanOrEqual(190 - 6);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(230 + 2);
    expect(r!.y + r!.height).toBeLessThanOrEqual(230 + 6);
  });

  it('keeps showing the page however fast it scrolls', () => {
    expect(covers(rects([at(0), at(2400), at(4000)], shot(300)), 100, 300)).toBe(true);
    // The field is far away in this picture: nothing to cover.
    expect(rects([at(0), at(2400), at(4000)], shot(3000))).toEqual([]);
  });

  it('follows a page that scrolls sideways', () => {
    const side = (x: number) => report({ scroll: { x, y: 0 }, areas: [{ x: 600 - x, y: 50, width: 200, height: 40 }] });
    const [r] = rects([side(0), side(120), side(240)], shot(0, { scroll: { x: 150, y: 0 } }));
    expect(r!.x).toBeLessThanOrEqual(450 - 2);
    expect(r!.x + r!.width).toBeLessThanOrEqual(650 + 6);
  });

  it('leaves the mask of a fixed field where it is', () => {
    const fixed = (scroll: number) => at(scroll, { y: 20, pinned: true });
    const [r, ...others] = rects([fixed(200), fixed(350), fixed(500)], shot(410));
    expect(others).toEqual([]);
    expect(r!.y).toBeLessThanOrEqual(18);
    expect(r!.y + r!.height).toBeLessThanOrEqual(66);
  });

  it('covers both places of a sticky field that just stopped moving with the page', () => {
    // It scrolls with the page until it reaches the top at 600, then stays there.
    const sticky = (scroll: number) => at(scroll, { y: Math.max(0, 600 - scroll), pinned: true });
    const list = rects([sticky(500), sticky(560), sticky(640)], shot(580));
    expect(covers(list, 100, 20)).toBe(true);
    const later = rects([sticky(500), sticky(560), sticky(640)], shot(620));
    expect(covers(later, 100, 0)).toBe(true);
  });

  it('covers the whole way of a fixed field that a script moves along with the page, however fast', () => {
    // At each step the page is measured twice: when Chrome has scrolled it, and when the script has run.
    const fixed = (scroll: number, y: number) => at(scroll, { y, pinned: true });
    const list = rects([fixed(0, 450), fixed(205, 450), fixed(205, 245), fixed(410, 245), fixed(410, 40)], shot(300));
    for (const y of [450, 245, 40]) expect(covers(list, 100, y)).toBe(true);
    // Nothing beside it is hidden.
    for (const r of list) expect(r.x + r.width).toBeLessThanOrEqual(306);
  });

  it('hides the picture when that would cover most of it', () => {
    const fixed = (scroll: number, y: number) => at(scroll, { x: 0, y, width: 900, pinned: true });
    const reports = [fixed(0, 450), fixed(410, 450), fixed(410, 40)];
    expect(planFrame({ reports, image, shot: shot(300) })).toEqual({ kind: 'black', reason: 'Private region moved' });
  });

  it('covers both places when a pinned field was only seen on a page at rest', () => {
    // Nothing tells whether it moves with the page.
    const list = rects([at(200, { pinned: true }), at(200, { pinned: true })], shot(260));
    expect(covers(list, 100, 400)).toBe(true);
    expect(covers(list, 100, 340)).toBe(true);
  });

  it('covers the whole way of a field that also moves by itself', () => {
    // An animation moves it 60 pixels down the page while the page scrolls.
    const moving = (scroll: number, down: number) => at(scroll, { y: 600 + down - scroll });
    const [r] = rects([moving(200, 0), moving(260, 30), moving(320, 60)], shot(280));
    expect(r!.y).toBeLessThanOrEqual(320 - 60);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(420 + 60);
  });

  it('covers the whole way of a field in a fixed panel that scrolls by itself', () => {
    // The page stands still; the panel moves the field from 300 to 240.
    const panel = (y: number) => at(200, { y, pinned: true });
    const [r] = rects([panel(300), panel(270), panel(240)], shot(200));
    expect(r!.y).toBeLessThanOrEqual(240 - 60);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(340 + 60);
  });

  it('covers both places of a field in a fixed panel that was scrolled as far as the page', () => {
    // It looks as if the field moved with the page. The panel's list and the page can be at different points of that way.
    const panel = (scroll: number, y: number) => at(scroll, { y, pinned: true, clip: { x: 0, y: 100, width: 400, height: 400 } });
    const list = rects([panel(200, 300), panel(260, 240)], shot(260));
    for (const y of [300, 240]) expect(covers(list, 100, y)).toBe(true);
    // The whole panel moves with the page: its mask needs no room.
    const [r] = rects([at(200, { y: 300, pinned: true, clip: { x: 0, y: 100, width: 400, height: 400 } }),
      at(260, { y: 240, pinned: true, clip: { x: 0, y: 40, width: 400, height: 400 } })], shot(260));
    expect(r!.height).toBeLessThanOrEqual(40 + 6);
  });

  it('covers where the page says the field is when the picture claims an impossible position', () => {
    // A page that counts its scroll position differently must not shift the mask away.
    const list = rects([at(200), at(230), at(260)], shot(4000));
    for (const y of [400, 370, 340]) expect(covers(list, 100, y)).toBe(true);
  });

  it('converts the scroll position of a page zoomed in Chrome', () => {
    // At 200% the feed counts 820 screen pixels for 410 page pixels.
    const zoomed = (scroll: number) => at(scroll, {}, { browserZoom: 2 });
    const [r] = rects([zoomed(200), zoomed(350), zoomed(500)], shot(820, { view: { width: 2000, height: 1000 } }), { width: 1920, height: 960 });
    expect(r!.y).toBeLessThanOrEqual((190 - 2) * 1.92);
    expect(r!.y).toBeGreaterThanOrEqual((190 - 6) * 1.92);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual((230 + 2) * 1.92);
  });

  it('follows a pinch-zoomed page while its view moves', () => {
    // Twice enlarged; the visible corner is at (50, 300 + n) of the page.
    const pinched = (y: number) => report({
      zoom: { scale: 2, x: 50, y: y - 300 }, scroll: { x: 50, y },
      areas: [{ x: 100, y: 100, width: 200, height: 40 }],
    });
    const [r] = rects([pinched(300), pinched(330), pinched(360)], shot(340, { scroll: { x: 50, y: 340 }, scale: 2 }));
    expect(r!.x).toBeLessThanOrEqual((100 - 50) * 2 - 4);
    expect(r!.y).toBeLessThanOrEqual((400 - 340) * 2 - 4);
    expect(r!.y).toBeGreaterThanOrEqual((400 - 340) * 2 - 12);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual((440 - 340) * 2 + 4);
  });

  it('is not shown when it was taken at another window size or zoom', () => {
    const plan = (picture: FeedShot) => planFrame({ reports: [at(200), at(200)], image, shot: picture });
    expect(plan(shot(200, { view: { width: 1000, height: 440 } }))).toMatchObject({ kind: 'black', reason: 'Window resized' });
    expect(plan(shot(200, { scale: 1.5 }))).toMatchObject({ kind: 'black', reason: 'Zoom changed' });
  });

  it('still refuses pages that changed their private fields', () => {
    const more = at(300);
    more.areas = [...more.areas, { x: 0, y: 0, width: 10, height: 10 }];
    expect(planFrame({ reports: [at(200), more], image, shot: shot(250) })).toMatchObject({ kind: 'black', reason: 'Private regions changed' });
  });
});

// Feeds add posts ahead of the screen and remove them behind it. The page tells
// private parts apart, and says which ones a script has only just added.
describe('private parts that come and go around a live picture', () => {
  type Part = Partial<PrivateArea> & { id: number; y: number };
  const at = (y: number, ...parts: Part[]) =>
    report({ scroll: { x: 0, y }, areas: parts.map((part) => ({ x: 100, width: 200, height: 40, ...part })) });
  // Two picture pixels for each page pixel.
  const picture = { width: 2000, height: 1000 };
  /** The page was measured every 16 ms, or at these times. */
  const plan = (reports: RegionReport[], y: number, times = reports.map((_, i) => i * 16)) =>
    planFrame({
      reports: reports.map((r, i) => ({ ...r, at: times[i] })),
      image: picture,
      shot: { at: 0, scroll: { x: 0, y }, view: { width: 1000, height: 500 }, scale: 1 },
    });
  const changed = { kind: 'black', reason: 'Private regions changed' };
  const here = { id: 1, y: 100 };

  it('covers one from the moment it was added', () => {
    const reports = [at(200), at(210, { id: 1, y: 300, added: true }), at(220, { id: 1, y: 290 }), at(230, { id: 1, y: 280 })];
    const result = plan(reports, 220);
    if (result.kind !== 'mask') throw new Error(JSON.stringify(result));
    expect(result.rects).toHaveLength(1);
    expect(result.rects[0]!.y).toBeLessThanOrEqual(290 * 2);
    expect(result.rects[0]!.y + result.rects[0]!.height).toBeGreaterThanOrEqual(330 * 2);
    expect(result.rects[0]!.height).toBeLessThanOrEqual(2 * (40 + 6));
  });

  it('covers everywhere it was since then, when a script still moves it into place', () => {
    const reports = [at(200), at(200, { id: 1, y: 300, added: true }), at(200, { id: 1, y: 360 }), at(200, { id: 1, y: 360 })];
    const result = plan(reports, 200);
    if (result.kind !== 'mask') throw new Error(JSON.stringify(result));
    expect(result.rects[0]!.y).toBeLessThanOrEqual(300 * 2);
    expect(result.rects[0]!.y + result.rects[0]!.height).toBeGreaterThanOrEqual(400 * 2);
  });

  it('leaves out what was added after the picture was taken', () => {
    expect(plan([at(200), at(200), at(200, { ...here, added: true })], 200)).toMatchObject({ kind: 'mask', rects: [] });
  });

  it('hides the picture when one shows up that was not added just then: it may have been anywhere', () => {
    expect(plan([at(200), at(200, here), at(200, here)], 200)).toMatchObject(changed);
    // It was there, went, and came back in an unknown way.
    expect(plan([at(200, here), at(200), at(200, here)], 200)).toMatchObject(changed);
  });

  it('covers one that was removed, where it was', () => {
    const result = plan([at(200, { id: 1, y: 300 }), at(220, { id: 1, y: 280 }), at(230)], 225);
    if (result.kind !== 'mask') throw new Error(JSON.stringify(result));
    expect(result.rects[0]!.y).toBeLessThanOrEqual(275 * 2);
    expect(result.rects[0]!.y + result.rects[0]!.height).toBeGreaterThanOrEqual(315 * 2);
  });

  it('hides the picture when one was removed on its way, or was seen only once: its last place is not known', () => {
    expect(plan([at(200, { id: 1, y: 300 }), at(200, { id: 1, y: 330 }), at(200)], 200)).toMatchObject(changed);
    expect(plan([at(200, here), at(200)], 200)).toMatchObject(changed);
    expect(plan([at(200), at(200, { ...here, added: true }), at(200)], 200)).toMatchObject(changed);
  });

  it('hides the picture when one was removed a while after it was last seen: it may have moved meanwhile', () => {
    const reports = [at(200, { id: 1, y: 100 }), at(220, { id: 1, y: 80 }), at(230)];
    expect(plan(reports, 225, [0, 16, 48])).toMatchObject({ kind: 'mask', rects: [{}] });
    expect(plan(reports, 225, [0, 16, 300])).toMatchObject(changed);
    expect(plan(reports, 225, [])).toMatchObject(changed);
  });

  it('hides the picture when one was removed while the page stood still: a box may have begun to scroll', () => {
    expect(plan([at(200, here), at(200, here), at(200, here), at(200)], 200)).toMatchObject(changed);
    // So little scrolling does not prove that this one moved along with the page.
    expect(plan([at(200, here), at(203, { id: 1, y: 97 }), at(203)], 203)).toMatchObject(changed);
  });

  it('covers one that stayed in place until it was removed, while the page scrolled on', () => {
    const bar = (y: number) => ({ id: 1, y, pinned: true });
    const result = plan([at(200, bar(20)), at(230, bar(20)), at(260), at(290)], 250);
    if (result.kind !== 'mask') throw new Error(JSON.stringify(result));
    // It may have begun to scroll with the page, like a sticky heading at the end of its section.
    expect(result.rects[0]!.y).toBe(0);
    expect(result.rects[0]!.y + result.rects[0]!.height).toBeGreaterThanOrEqual(60 * 2);
    // This one moved by itself.
    expect(plan([at(200, bar(20)), at(230, bar(60)), at(260), at(290)], 250)).toMatchObject(changed);
  });

  it('covers one that scrolled out of its box before it was removed, but not one that was still in sight', () => {
    const clip = { x: 0, y: 100, width: 1000, height: 300 };
    const row = (y: number) => at(200, { id: 1, y, clip });
    const result = plan([row(140), row(90), row(40), at(200)], 200);
    if (result.kind !== 'mask') throw new Error(JSON.stringify(result));
    expect(result.rects[0]!.y).toBeLessThanOrEqual(100 * 2);
    expect(result.rects[0]!.y + result.rects[0]!.height).toBeGreaterThanOrEqual(180 * 2);
    expect(plan([row(240), row(190), row(140), at(200)], 200)).toMatchObject(changed);
    // A box that is pulled past its end can still show it.
    const pulled = at(200, { id: 1, y: 40, clip, slip: { left: 0, right: 0, up: 0, down: 80 } });
    expect(plan([row(140), row(90), pulled, at(200)], 200)).toMatchObject(changed);
    // Too long ago: the box may have turned back meanwhile.
    expect(plan([row(140), row(90), row(40), at(200)], 200, [0, 16, 32, 300])).toMatchObject(changed);
    // This box stood still, but it may have begun to scroll just then. Far outside of it, that does not matter.
    expect(plan([row(40), row(40), at(200)], 200)).toMatchObject(changed);
    expect(plan([row(-70), row(-70), at(200)], 200)).toMatchObject({ kind: 'mask', rects: [] });
  });

  it('ignores those that come and go far from the screen', () => {
    const reports = [at(200, { id: 1, y: -900 }), at(230, { id: 2, y: 1500, added: true }), at(260, { id: 2, y: 1470 })];
    expect(plan(reports, 240)).toMatchObject({ kind: 'mask', rects: [] });
  });

  it('never takes one for another', () => {
    // The first one leaves and a last one comes: as many as before.
    const reports = [
      at(200, { id: 1, y: -700 }, { id: 2, y: 200 }), at(210, { id: 1, y: -710 }, { id: 2, y: 190 }),
      at(220, { id: 2, y: 180 }, { id: 3, y: 1400, added: true }), at(230, { id: 2, y: 170 }, { id: 3, y: 1390 }),
    ];
    const result = plan(reports, 220);
    if (result.kind !== 'mask') throw new Error(JSON.stringify(result));
    expect(result.rects).toHaveLength(1);
    expect(result.rects[0]!.height).toBeLessThanOrEqual(2 * (40 + 6));
  });

  it('does not cover what has no size, but everything it grows to', () => {
    const slot = { id: 1, y: 200, height: 0 };
    expect(plan([at(200, slot), at(200, slot)], 200)).toMatchObject({ kind: 'mask', rects: [] });
    const result = plan([at(200, slot), at(200, { ...slot, height: 120 })], 200);
    if (result.kind !== 'mask') throw new Error(JSON.stringify(result));
    expect(result.rects[0]!.y + result.rects[0]!.height).toBeGreaterThanOrEqual(320 * 2);
  });

  it('still hides screenshots, which do not say what they show', () => {
    const reports = [at(200), at(200, { ...here, added: true }), at(200, here)];
    expect(planFrame({ reports, image: picture })).toMatchObject(changed);
    expect(planFrame({ reports: [at(200, here), at(200, { ...here, id: 2 })], image: picture })).toMatchObject(changed);
  });
});

// A field in a scrolling box is only visible inside that box, so its mask must
// not slide over the headings and buttons around the box.
describe('a private area inside a scrolling box', () => {
  const box = { x: 50, y: 100, width: 400, height: 300 };
  const inBox = (y: number, clip: PrivateArea['clip'] = box) =>
    report({ scroll: { x: 0, y: 0 }, areas: [{ x: 100, y, width: 200, height: 40, clip }] });
  const shot: FeedShot = { at: 0, scroll: { x: 0, y: 0 }, view: { width: 1000, height: 500 }, scale: 1 };
  const plan = (...reports: RegionReport[]) => planFrame({ reports, image, shot });

  describe('confirmed wheel scrolling in a list', () => {
    // One 80 ms main-thread pause combines five steps into one report.
    const scroll = (reverse = false): RegionReport[] => [-224, -208, -192, -176, -160, -144, -128, -112, -32, -16, 0, 16, 32].map(ms => {
      const delta = reverse ? -ms : ms;
      return {
        ...inBox(0), at: 5000 + ms, frame: 5000 + ms,
        areas: [{ id: 7, x: 100, y: 200 - delta, width: 200, height: 40,
          clip: { ...box, y: 0, height: 500 }, wheel: { id: 4, top: 500 + delta, direction: reverse ? -1 : 1, turn: 50 + ms / 16, since: 1, distance: 500 + ms } }],
      };
    });
    const planFor = (reports: RegionReport[], scrollLag?: number) =>
      planFrame({ reports, image, shot: { ...shot, at: 5000, lag: 200, scrollLag } });

    it.each([false, true])('covers the whole bracket but does not project a combined step twice (reverse %s)', reverse => {
      const reports = scroll(reverse);
      const plan = planFor(reports, 120);
      if (plan.kind !== 'mask') throw new Error(plan.reason);
      const [mask] = plan.rects;
      for (const report of reports.filter(r => r.at! >= 4872)) {
        const { y, height } = report.areas[0]!;
        expect(mask!.y).toBeLessThanOrEqual(Math.max(0, y - 16));
        expect(mask!.y + mask!.height).toBeGreaterThanOrEqual(Math.min(500, y + height + 16));
      }
      expect(mask!.height).toBeLessThan(250);
    });

    it.each(['missing', 'reversed', 'script', 'owner', 'clip', 'resize', 'spring', 'sticky', 'zoom', 'old', 'no-after',
      'single-tick', 'interruption', 'unmatched-jump', 'acceleration', 'invalid-frame', 'changed-clip'])(
      'keeps the full conservative plan for %s evidence', issue => {
        const reports = scroll();
        const area = reports[7]!.areas[0]!;
        if (issue === 'interruption') area.wheel!.since++;
        if (issue === 'single-tick') for (const r of reports) r.areas[0]!.wheel!.turn = 1;
        if (issue === 'unmatched-jump' || issue === 'acceleration') {
          const last = reports.at(-1)!.areas[0]!;
          last.wheel!.top += 144;
          last.y -= 144;
          if (issue === 'acceleration') last.wheel!.distance += 144;
        }
        if (issue === 'invalid-frame') reports.at(-1)!.frame = NaN;
        if (issue === 'changed-clip') area.clip!.height++;
        if (issue === 'missing') delete area.wheel;
        if (issue === 'reversed') area.wheel!.direction *= -1;
        if (issue === 'script') area.y += 8;
        if (issue === 'owner') area.wheel!.id++;
        if (issue === 'clip') area.clip!.x++;
        if (issue === 'resize') area.height++;
        if (issue === 'spring') area.slip = { left: 0, right: 0, up: 1, down: 0 };
        if (issue === 'sticky') area.pinned = true;
        if (issue === 'zoom') reports[7]!.zoom = { scale: 2, x: 0, y: 0 };
        if (issue === 'old') reports[7]!.at = 4100;
        if (issue === 'no-after') reports.splice(-3);
        expect(planFor(reports, 120)).toEqual(planFor(reports));
      });
  });

  it('is covered only inside the box', () => {
    const result = plan(inBox(80), inBox(80));
    if (result.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(result));
    const [r] = result.rects;
    expect(r!.y).toBeGreaterThanOrEqual(96);
    expect(r!.y).toBeLessThanOrEqual(98);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(122);
  });

  describe('in a live picture that says how late it can be', () => {
    // The box scrolls half a pixel per millisecond and is reported every 20 ms, up to 60 ms after the picture.
    const passing = (clip?: PrivateArea['clip']) => Array.from({ length: 17 }, (_, i) => {
      const ms = i * 20 - 260;
      return { ...inBox(250 - ms / 2), areas: [{ x: 100, y: 250 - ms / 2, width: 200, height: 40, ...(clip && { clip }) }], at: 5000 + ms };
    });
    const covered = (reports: RegionReport[], lag?: number) => {
      const result = planFrame({ reports, image, shot: { ...shot, at: 5000, lag } });
      if (result.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(result));
      return { from: result.rects[0]!.y, to: result.rects[0]!.y + result.rects[0]!.height };
    };

    it('is covered where it was from then on, and one step further', () => {
      const { from, to } = covered(passing(box), 80);
      // From 290 to 220, and it moves 10 pixels from one report to the next.
      expect(from).toBeLessThanOrEqual(210);
      expect(from).toBeGreaterThanOrEqual(206);
      expect(to).toBeGreaterThanOrEqual(340);
      expect(to).toBeLessThanOrEqual(344);
    });

    it('is covered one of its longest steps further, when the page was busy for a moment', () => {
      const { from, to } = covered(passing(box).filter((r) => r.at < 4960 || r.at > 5020), 80);
      expect(from).toBeLessThanOrEqual(220 - 50);
      expect(to).toBeGreaterThanOrEqual(330 + 50);
    });

    it('is covered further back when the picture can be later', () => {
      expect(covered(passing(box), 200).to).toBeGreaterThanOrEqual(390);
    });

    it('does not need to know more about the rest of the page than usual', () => {
      // Another field came 170 ms before a picture that can be 200 ms late, and the box itself was there all along.
      const other = { x: 700, y: 20, width: 100, height: 20, id: 7 };
      const reports = passing(box).map((r) => ({ ...r, areas: [{ ...r.areas[0]!, id: 1 }, ...(r.at >= 4830 ? [other] : [])] }));
      const result = planFrame({ reports, image, shot: { ...shot, at: 5000, lag: 200 } });
      expect(result).toMatchObject({ kind: 'mask', rects: [{}, {}] });
    });

    it('is covered as if nothing was known about that when another page was open then', () => {
      const reports = passing(box).map((r) => (r.at < 4830 ? { ...r, documentKey: 'before' } : r));
      expect(covered(reports, 200)).toEqual(covered(reports.filter((r) => r.at >= 4830)));
    });

    it('is covered as if nothing was known about that when no report is old enough, or one has no time', () => {
      const all = covered(passing(box));
      expect(all).toEqual({ from: 98, to: 402 });
      expect(covered(passing(box), 300)).toEqual(covered(passing(box).filter((r) => r.at >= 4840)));
      expect(covered(passing(box).map((r) => ({ ...r, at: undefined })), 80)).toEqual(all);
    });

    it('is covered everywhere it was when it is not in a box: a script moves it', () => {
      expect(covered(passing(), 80).to).toBeGreaterThanOrEqual(420);
    });
  });

  it('needs no mask once it is scrolled out of the box', () => {
    const result = plan(inBox(20), inBox(20));
    expect(result).toMatchObject({ kind: 'mask' });
    expect(result.kind === 'mask' && result.rects.every((r) => !r.width || !r.height)).toBe(true);
  });

  it('is covered along its way inside the box while the box scrolls', () => {
    const result = plan(inBox(330), inBox(250), inBox(200));
    if (result.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(result));
    const [r] = result.rects;
    expect(r!.y).toBeLessThanOrEqual(98);
    expect(r!.y).toBeGreaterThanOrEqual(96);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(400);
    expect(r!.y + r!.height).toBeLessThanOrEqual(404);
  });

  it('keeps showing the page during a fast scroll of a box that covers little of it', () => {
    const small = { x: 50, y: 100, width: 220, height: 380 };
    expect(plan(inBox(900, small), inBox(500, small), inBox(100, small)).kind).toBe('mask');
    // A box as large as the page would turn everything black: the last picture is held instead.
    const large = { x: 0, y: 0, width: 1000, height: 500 };
    const wide = (y: number) => report({ scroll: { x: 0, y: 0 }, areas: [{ x: 0, y, width: 1000, height: 40, clip: large }] });
    expect(plan(wide(900), wide(500), wide(100))).toMatchObject({ kind: 'black', reason: 'Private region moved' });
  });

  it('moves the box with the page', () => {
    const scrolled = (scroll: number) => report({
      scroll: { x: 0, y: scroll },
      areas: [{ x: 100, y: 380 - scroll, width: 200, height: 40, clip: { ...box, y: 100 - scroll } }],
    });
    const result = planFrame({ reports: [scrolled(0), scrolled(60), scrolled(90)], image, shot: { ...shot, scroll: { x: 0, y: 50 } } });
    if (result.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(result));
    // The box ends at 350 in this picture, so the lower half of the field is cut off there.
    const [r] = result.rects;
    expect(r!.y).toBeLessThanOrEqual(328);
    expect(r!.y + r!.height).toBeGreaterThanOrEqual(350);
    expect(r!.y + r!.height).toBeLessThanOrEqual(354);
  });

  it('is covered as far as it may have been pulled past the end of the box', () => {
    const pulled = (up: number) => {
      const seen = inBox(300);
      seen.areas[0]!.slip = { left: 0, right: 0, up, down: 0 };
      return seen;
    };
    for (const result of [plan(inBox(300), pulled(60), pulled(20)), planFrame({ reports: [inBox(300), pulled(60), pulled(20)], image })]) {
      if (result.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(result));
      const [r] = result.rects;
      expect(r!.y).toBeLessThanOrEqual(240);
      expect(r!.y).toBeGreaterThanOrEqual(230);
      expect(r!.y + r!.height).toBeLessThanOrEqual(345);
    }
  });

  it('is covered everywhere when a report does not say which box it is in', () => {
    const unknown = inBox(80);
    delete unknown.areas[0]!.clip;
    const result = plan(inBox(80), unknown);
    if (result.kind !== 'mask') throw new Error('expected mask, got ' + JSON.stringify(result));
    expect(result.rects[0]!.y).toBeLessThanOrEqual(78);
  });
});

describe('remembering a page that stays the same', () => {
  it('still knows it after a long time without a change', () => {
    const history = new RegionHistory();
    for (let at = 1000; at <= 20_000; at += 100) history.add(report({ at, frame: at }), at);
    // Only the first and the last time it was measured.
    expect(history.since(3000)).toMatchObject([{ at: 1000 }, { at: 20_000 }]);
    expect(history.stillSince).toBe(1000);
    expect(history.newest).toBe(20_000);
  });

  it('knows how long the page took from one change to the next', () => {
    const history = new RegionHistory();
    // It was asked more often than it changed.
    for (const [y, at] of [[0, 1000], [0, 1300], [10, 1400], [20, 1417], [20, 1430], [30, 1477], [40, 1600]] as const)
      history.add(report({ scroll: { x: 0, y } }), at);
    expect(history.slowest(1410, 1450)).toBe(60);
    expect(history.slowest(1410, 1500)).toBe(123);
    expect(history.slowest(1400, 1410)).toBe(400);
    expect(history.slowest(1700, 1800)).toBe(0);
  });

  it('counts scrolling as a change', () => {
    const history = new RegionHistory();
    history.add(report({ scroll: { x: 0, y: 0 }, frame: 1000 }), 1000);
    history.add(report({ scroll: { x: 0, y: 40 }, frame: 1100 }), 1100);
    expect(history.stillSince).toBe(1100);
    expect(history.since(1200)).toHaveLength(2);
  });
});
