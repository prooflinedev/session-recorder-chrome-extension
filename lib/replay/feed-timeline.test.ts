import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegionReport } from '@/lib/privacy/mask-plan';
import { FeedTimeline, type FeedStep, type Regions } from './feed-timeline';

// Live pictures of a tab become a steady video: every picture is shown with the
// private areas covered where the page says they were around that moment.

const START = 1_000_000;
type Image = { width: number; height: number; close: () => void; from: string };
type Page = (now: number) => Partial<RegionReport> | undefined;

function report(overrides: Partial<RegionReport> = {}): RegionReport {
  return {
    documentKey: 'doc',
    viewport: { width: 1000, height: 500 },
    scroll: { x: 0, y: 0 },
    areas: [{ x: 100, y: 50, width: 200, height: 40 }],
    ...overrides,
  };
}

function setup(page: Page = () => ({}), answer: (regions: Regions, since: number, quick: boolean) => Regions | Promise<Regions> = (r) => r) {
  let closed = 0, opened = 0;
  const refreshes: number[] = [];
  const timeline = new FeedTimeline<Image>({
    regions: async (_hidden, since, quick) => {
      await new Promise((resolve) => setTimeout(resolve, 3));
      const now = Date.now();
      const seen = page(now);
      return answer({ report: seen && { ...report(seen), at: now, frame: now } }, since, quick);
    },
    refresh: () => { refreshes.push(Date.now()); },
    decode: async (data) => {
      opened++;
      return { width: 1000, height: 500, from: data, close: () => { closed++; } };
    },
  });
  /** A picture taken now. It arrives 10 ms later. */
  const picture = (name = String(Date.now() - START), more: { x?: number; y?: number; view?: { width: number; height: number }; first?: boolean } = {}) => {
    const at = Date.now();
    setTimeout(() => timeline.add({
      data: name,
      shot: { at, scroll: { x: more.x ?? 0, y: more.y ?? 0 }, view: more.view ?? { width: 1000, height: 500 }, scale: 1, first: more.first },
    }), 10);
  };
  const steps: FeedStep<Image>[] = [];
  /** When each picture was given out, by its name. */
  const given = new Map<string, number>();
  let going = true;
  const consume = async (liveDelay?: number) => {
    while (going) {
      const step = await timeline.next(liveDelay);
      steps.push(step);
      if (step.kind === 'picture') {
        given.set(step.image.from, Date.now());
        step.image.close();
      }
      if (step.kind === 'ended') return;
    }
  };
  return {
    timeline, picture, steps, given, refreshes, consume,
    stop: () => { going = false; timeline.end(); },
    leaks: () => opened - closed,
    of: <K extends FeedStep<Image>['kind']>(kind: K) => steps.filter((s): s is Extract<FeedStep<Image>, { kind: K }> => s.kind === kind),
  };
}
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const names = (steps: FeedStep<Image>[]) => steps.flatMap((s) => (s.kind === 'picture' ? [s.image.from] : []));
/** Runs until the page is known well enough to show pictures. */
async function warmUp(feed: ReturnType<typeof setup>) {
  void feed.consume();
  await wait(200);
  feed.steps.length = 0;
}

describe('making video of live pictures', () => {
  beforeEach(() => { vi.useFakeTimers({ now: START }); });
  afterEach(() => { vi.useRealTimers(); });

  it('shows a picture with its private areas covered, at the time it was taken', async () => {
    const feed = setup();
    await warmUp(feed);
    feed.picture('a');
    const at = Date.now();
    await wait(60);
    const [step] = feed.of('picture');
    expect(step).toMatchObject({ at, image: { from: 'a' }, plan: { kind: 'mask' } });
    expect(step!.plan.rects).toHaveLength(1);
    feed.stop();
  });

  it('is not shown before the page has said what it looked like just after', async () => {
    // A list with private names opens in the same moment: only the next report knows it.
    let open = false;
    const feed = setup(() => ({ areas: open ? [...report().areas, { x: 100, y: 90, width: 200, height: 80 }] : report().areas }));
    await warmUp(feed);
    open = true;
    feed.picture('list open');
    await wait(100);
    expect(names(feed.steps)).toEqual([]);
    feed.stop();
  });

  it('keeps every picture of a scrolling page, in order and with its own time', async () => {
    const feed = setup((now) => ({ scroll: { x: 0, y: now - START }, areas: [{ x: 100, y: 900 - (now - START), width: 200, height: 40 }] }));
    await warmUp(feed);
    const taken: number[] = [];
    for (let i = 0; i < 30; i++) {
      taken.push(Date.now());
      feed.picture(String(i), { y: Date.now() - START });
      await wait(33);
    }
    await wait(100);
    expect(names(feed.steps)).toEqual(taken.map((_, i) => String(i)));
    expect(feed.of('picture').map((s) => s.at)).toEqual(taken);
    // The mask sits on the field in each of them.
    for (const { at, plan } of feed.of('picture')) {
      const [r] = plan.rects;
      const y = 900 - (at - START);
      if (y < 20 || y > 440) continue;
      expect(r!.y).toBeGreaterThanOrEqual(y - 6);
      expect(r!.y + r!.height).toBeLessThanOrEqual(y + 46);
    }
    feed.stop();
  });

  describe('with a list that scrolls inside the page', () => {
    // One pixel per millisecond. The field is at the top of the box at first.
    const clip = { x: 50, y: 0, width: 300, height: 500 };
    const place = (at: number) => 450 - (at - START);
    const areas = (at: number) => [{ x: 100, y: place(at), width: 200, height: 40, clip }];
    // The page notes by itself where the list is, in every frame.
    const list = (stops = Number.POSITIVE_INFINITY) => setup(
      (now) => ({ areas: areas(Math.min(now, stops)) }),
      (regions, since) => ({ ...regions, notes: Array.from({ length: 40 }, (_, i) => Math.floor(Date.now() / 16) * 16 - (39 - i) * 16)
        .filter((at) => at > since && at >= START && at < stops).map((at) => report({ areas: areas(at), at })) }),
    );
    const covers = (step: { plan: { rects: { y: number; height: number }[] } }, y: number) =>
      step.plan.rects.some((r) => r.y <= Math.max(0, y) && r.y + r.height >= Math.min(500, y + 40));

    it('covers little more than the field while pictures come steadily', async () => {
      const feed = list();
      void feed.consume();
      for (let i = 0; i < 15; i++) {
        feed.picture(String(i));
        await wait(33);
      }
      await wait(100);
      const steady = feed.of('picture').filter(({ at }) => at > START + 320 && place(at) > 0);
      expect(steady.length).toBeGreaterThanOrEqual(3);
      for (const step of steady) {
        // It may be up to 80 ms late, and reports are up to 33 ms apart.
        for (const late of [0, 40, 80]) expect(covers(step, place(step.at - late))).toBe(true);
        expect(step.plan.rects[0]!.y + step.plan.rects[0]!.height).toBeLessThanOrEqual(place(step.at) + 40 + 80 + 2 * 36 + 4);
      }
      feed.stop();
    });

    it('covers more of its way while the page is slow', async () => {
      // Chrome draws the list at a new place only every 70 ms.
      const slow = (at: number) => place(at - ((at - START) % 70));
      const feed = setup((now) => ({ areas: [{ x: 100, y: slow(now), width: 200, height: 40, clip }] }));
      void feed.consume();
      for (let i = 0; i < 15; i++) {
        feed.picture(String(i));
        await wait(33);
      }
      await wait(100);
      const steady = feed.of('picture').filter(({ at }) => at > START + 320);
      expect(steady.length).toBeGreaterThanOrEqual(4);
      // It may be 80 + 50 ms late, was at that place for up to 70 ms, and can have moved on by as much again.
      for (const step of steady) expect(covers(step, place(step.at - 195))).toBe(true);
      feed.stop();
    });

    it('covers more of its way when pictures come late', async () => {
      const feed = list();
      void feed.consume();
      for (let i = 0; i < 4; i++) {
        feed.picture(String(i));
        await wait(33);
      }
      // Chrome is held up for a moment.
      await wait(147);
      feed.picture('late');
      await wait(33);
      feed.picture('next');
      await wait(100);
      const late = feed.of('picture').filter((s) => ['late', 'next'].includes(s.image.from));
      expect(late).toHaveLength(2);
      for (const step of late) expect(covers(step, place(step.at - 245))).toBe(true);
      feed.stop();
    });

    it('takes one fresh picture once the list has stopped, when that shows it as well as it can', async () => {
      const feed = list(START + 300);
      void feed.consume();
      for (let i = 0; i < 10; i++) {
        feed.picture(String(i));
        await wait(33);
      }
      // The fresh picture could still show where the list was 250 ms before.
      while (!feed.refreshes.length && Date.now() < START + 1000) await wait(5);
      expect(feed.refreshes[0]).toBeGreaterThan(START + 300 + 250);
      feed.picture('fresh');
      await wait(1000);
      expect(feed.refreshes).toHaveLength(1);
      const { image, plan } = feed.of('picture').at(-1)!;
      expect(image.from).toBe('fresh');
      expect(plan.rects).toEqual([{ x: 98, y: 148, width: 204, height: 44 }]);
      feed.stop();
    });
  });

  describe('with a side column that a script moves along with the page', () => {
    const column = (scroll: number, y: number) => ({ scroll: { x: 0, y: scroll }, areas: [{ x: 100, y, width: 200, height: 40, pinned: true }] });
    const covered = (step: { plan: { rects: { y: number; height: number }[] } } | undefined, y: number) =>
      step!.plan.rects.some((r) => r.y <= y && r.y + r.height >= y + 40);

    it('covers where the column was until the script ran', async () => {
      // Chrome scrolls by 60 pixels and shows that at once. The script runs a moment later.
      let page = column(200, 300);
      const scrolled: RegionReport[] = [];
      const feed = setup(() => page, (r, since) => ({ ...r, notes: scrolled.filter((s) => s.at! >= since) }));
      await warmUp(feed);
      feed.picture('scrolled', { y: 260 });
      await wait(5);
      scrolled.push({ ...report(column(260, 300)), at: Date.now() });
      page = column(260, 240);
      await wait(100);
      const [step] = feed.of('picture');
      expect(covered(step, 300)).toBe(true);
      expect(covered(step, 240)).toBe(true);
      feed.stop();
    });

    it('does not take what the page said before it failed to answer as proof', async () => {
      let answers = true;
      const scrolled = [{ ...report(column(200, 300)), at: START + 10 }];
      const feed = setup(() => (answers ? column(200, 300) : undefined), (r, since) => ({ ...r, notes: scrolled.filter((s) => s.at! >= since) }));
      await warmUp(feed);
      answers = false;
      await wait(150);
      answers = true;
      await wait(105);
      feed.steps.length = 0;
      feed.picture('too early', { y: 200 });
      await wait(60);
      expect(names(feed.steps)).toEqual([]);
      feed.stop();
    });
  });

  describe('searching the page for private fields that nothing announces', () => {
    /** A page that draws 60 times a second and takes `ms` for a search. Notes the frames it was searched in, and how often it was only measured. */
    function searching(ms: number, liveDelay?: number, change: (regions: Regions, quick: boolean) => Regions = (r) => r) {
      const searched: number[] = [];
      let quick = 0;
      const feed = setup(undefined, async (r, _since, quickly) => {
        await new Promise((resolve) => setTimeout(resolve, 1000 / 60 - (Date.now() % (1000 / 60))));
        const frame = Date.now();
        if (quickly) quick++;
        else {
          await new Promise((resolve) => setTimeout(resolve, ms));
          searched.push(frame);
        }
        return change({ report: { ...r.report!, at: Date.now(), frame }, took: quickly ? 0 : ms }, quickly);
      });
      const film = async (count: number) => {
        const taken = new Map<string, number>();
        for (let i = 0; i < count; i++) {
          taken.set(String(i), Date.now());
          feed.picture(String(i));
          await wait(33);
        }
        await wait(300);
        return taken;
      };
      void feed.consume(liveDelay);
      return { feed, searched, quick: () => quick, film };
    }

    it('is done once for several pictures when it takes long, and always after a picture before it is shown', async () => {
      const { feed, searched, quick, film } = searching(25);
      await wait(200);
      const taken = await film(30);
      expect([...feed.given.keys()]).toEqual([...taken.keys()]);
      for (const [name, at] of taken) expect(searched.some((t) => t >= at + 20 && t <= feed.given.get(name)!), name).toBe(true);
      expect(searched.length).toBeLessThanOrEqual(12);
      // Where things are is still measured around every picture.
      expect(quick()).toBeGreaterThanOrEqual(20);
      feed.stop();
    });

    it('is not done while nothing new has to be shown', async () => {
      const { feed, searched, film } = searching(25);
      await wait(200);
      await film(1);
      searched.length = 0;
      await wait(2000);
      expect(searched).toEqual([]);
      feed.stop();
    });

    it.each([0, 12, 25])('keeps pictures on time when the video is made as it plays and it takes %i ms', async (ms) => {
      const { feed, film } = searching(ms, 100);
      await wait(200);
      const taken = await film(30);
      // The first one says how long it takes.
      expect([...feed.given.keys()]).toEqual([...taken.keys()]);
      for (const [name, at] of [...taken].slice(2)) expect(feed.given.get(name)! - at, name).toBeLessThanOrEqual(100);
      feed.stop();
    });

    it('hides the pictures from before one was found', async () => {
      let open = false, found: number | undefined;
      const { feed, film } = searching(25, undefined, ({ report: seen }, quick) => {
        if (open && !quick) found ??= Date.now();
        // One of its other fields leaves the page at the same time: the number of areas says nothing.
        return { took: 25, report: { ...seen!, found, areas: found ? [{ x: 600, y: 300, width: 200, height: 40 }] : seen!.areas } };
      });
      await wait(200);
      await film(3);
      open = true;
      feed.steps.length = 0;
      feed.given.clear();
      const taken = await film(20);
      expect(feed.of('hidden')[0]).toMatchObject({ reason: 'Private regions changed' });
      for (const name of feed.given.keys()) expect(taken.get(name)!).toBeGreaterThan(found!);
      expect(feed.given.has('19')).toBe(true);
      feed.stop();
    });
  });

  it('repeats a page that stands still 30 times a second', async () => {
    const feed = setup();
    await warmUp(feed);
    feed.picture('a');
    await wait(1100);
    const same = feed.of('same').map((s) => s.at);
    expect(same.length).toBeGreaterThanOrEqual(28);
    for (const [i, at] of same.entries()) if (i) expect(at - same[i - 1]!).toBeCloseTo(1000 / 30, 0);
    feed.stop();
  });

  it('never repeats a picture after a newer one was taken', async () => {
    const feed = setup();
    await warmUp(feed);
    for (const gap of [500, 24, 42, 42, 90, 33, 33, 300]) {
      feed.picture();
      await wait(gap);
    }
    const at = feed.steps.flatMap((s) => (s.kind === 'ended' ? [] : [s.at]));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    for (const [i, t] of at.entries()) if (i) expect(t - at[i - 1]!).toBeGreaterThanOrEqual(16);
    feed.stop();
  });

  it('takes about every second picture of a page that draws 60 times a second', async () => {
    const feed = setup();
    await warmUp(feed);
    for (let i = 0; i < 60; i++) {
      feed.picture(String(i));
      await wait(i % 3 ? 17 : 16);
    }
    await wait(100);
    const shown = names(feed.steps);
    expect(shown.length).toBeGreaterThanOrEqual(28);
    expect(shown.length).toBeLessThanOrEqual(34);
    expect(shown.at(-1)).toBe('59');
    feed.stop();
  });

  it('waits for a page that froze, then shows what it drew meanwhile', async () => {
    let frozenUntil = 0;
    const feed = setup(undefined, async (regions) => {
      if (Date.now() < frozenUntil) {
        await new Promise((resolve) => setTimeout(resolve, frozenUntil - Date.now()));
        return { report: { ...regions.report!, at: Date.now() } };
      }
      return regions;
    });
    await warmUp(feed);
    feed.picture('before');
    await wait(100);
    frozenUntil = Date.now() + 700;
    for (let i = 0; i < 20; i++) {
      feed.picture(String(i));
      await wait(33);
    }
    expect(names(feed.steps)).not.toContain('19');
    await wait(200);
    expect(names(feed.steps)).toEqual(['before', ...Array.from({ length: 20 }, (_, i) => String(i))]);
    expect(feed.of('hidden')).toEqual([]);
    feed.stop();
  });

  // Chrome goes on drawing an animation or a scroll while a script runs, but always with the old page.
  it.each([
    ['removed', [], undefined],
    ['removed', [], 100],
    ['moved', [{ x: 100, y: 300, width: 200, height: 40 }], undefined],
  ])('covers a field that was just %s while the page is too busy to draw that (%#)', async (_what, after, liveDelay) => {
    const before = [{ x: 100, y: 200, width: 200, height: 40 }];
    let areas = before, busyUntil = 0, notes: RegionReport[] = [];
    const feed = setup(() => ({}), async (_, since) => {
      const frame = Date.now();
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, busyUntil - Date.now())));
      return { report: { ...report({ areas }), at: Date.now(), frame }, notes: notes.filter((note) => note.at! > since) };
    });
    void feed.consume(liveDelay);
    await wait(200);
    for (let i = 0; i < 40; i++) {
      if (i === 10) {
        areas = after;
        notes = [{ ...report({ areas }), at: Date.now() }];
        busyUntil = Date.now() + 500;
      }
      feed.picture(i > 10 && Date.now() >= busyUntil + 16 ? 'new page' : 'old page');
      await wait(16);
    }
    await wait(300);
    feed.stop();
    const old = feed.of('picture').filter((step) => step.image.from === 'old page');
    expect(old.length).toBeGreaterThan(2);
    expect(old.filter(({ plan }) => !plan.rects.some((r) => r.y <= 200 && r.y + r.height >= 240))).toEqual([]);
  });

  it('covers what was there before when the user comes back to a page that changed meanwhile', async () => {
    let areas = [{ x: 100, y: 200, width: 200, height: 40 }];
    let hidden = false, busyUntil = 0;
    // A hidden page answers at once. One that is shown answers when it draws.
    const feed = setup(() => ({}), async () => {
      if (hidden) return { report: { ...report({ areas }), at: Date.now() } };
      const frame = Date.now();
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, busyUntil - Date.now())));
      return { report: { ...report({ areas }), at: Date.now(), frame } };
    });
    await warmUp(feed);
    feed.picture('a');
    await wait(300);
    hidden = true;
    feed.timeline.setVisible(false);
    await wait(500);
    areas = [{ x: 100, y: 300, width: 200, height: 40 }];
    await wait(1000);
    hidden = false;
    busyUntil = Date.now() + 400;
    feed.timeline.setVisible(true);
    // Chrome puts the page on the screen as it was drawn last, until its scripts let it draw.
    await wait(8);
    feed.picture('old look');
    await wait(380);
    feed.picture('still the old look');
    await wait(500);
    feed.picture('new look');
    await wait(300);
    feed.stop();
    const covers = (y: number) => feed.of('picture').filter(({ plan }) => plan.rects.some((r) => r.y <= y && r.y + r.height >= y + 40)).map(({ image }) => image.from);
    expect(covers(200)).toEqual(['a', 'old look', 'still the old look']);
    expect(covers(300)).toEqual(['old look', 'still the old look', 'new look']);
  });

  it('does not make up for an hour of sleep frame by frame', async () => {
    const feed = setup(() => ({}), (regions) => ({ ...regions, covered: false }));
    await warmUp(feed);
    feed.picture('a');
    await wait(100);
    feed.timeline.setVisible(false);
    await wait(500);
    feed.steps.length = 0;
    vi.setSystemTime(Date.now() + 3_600_000);
    await wait(100);
    feed.stop();
    expect(feed.of('hidden').length).toBeLessThan(100);
  });

  it('takes a fresh picture when a still page has a larger mask than it needs', async () => {
    // The field jumped just before the picture, so both places had to be covered.
    let y = 50;
    const feed = setup(() => ({ areas: [{ x: 100, y, width: 200, height: 40 }] }));
    await warmUp(feed);
    y = 90;
    await wait(20);
    feed.picture('moved');
    await wait(60);
    expect(feed.of('picture').at(-1)!.plan.rects[0]!.y).toBeLessThan(50);
    await wait(200);
    expect(feed.refreshes).toHaveLength(1);
    feed.picture('fresh');
    await wait(60);
    const { plan, image } = feed.of('picture').at(-1)!;
    expect(image.from).toBe('fresh');
    expect(plan.rects[0]!.y).toBeGreaterThanOrEqual(86);
    // Nothing left to improve.
    await wait(1000);
    expect(feed.refreshes).toHaveLength(1);
    feed.stop();
  });

  // Seen in Chrome 159: the first picture after a start can show the page one step further than it says.
  describe('with a first picture that can be further along than it says', () => {
    const scrolled = (y: number) => ({ scroll: { x: 0, y }, areas: [{ x: 100, y: 300 - y, width: 200, height: 40 }] });

    it('leaves it out while the page scrolls', async () => {
      const at = (now: number) => Math.floor((now - START) / 33) * 20;
      const feed = setup((now) => scrolled(at(now)));
      await warmUp(feed);
      for (let i = 0; i < 6; i++) {
        feed.picture(String(i), { y: at(Date.now()) - (i === 3 ? 20 : 0), first: i === 3 });
        await wait(33);
      }
      await wait(100);
      expect(names(feed.steps)).toEqual(['0', '1', '2', '4', '5']);
      expect(feed.of('hidden')).toEqual([]);
      expect(feed.leaks()).toBe(0);
      feed.stop();
    });

    it('goes by the next picture when the page itself does not know yet that it scrolled', async () => {
      const feed = setup(() => scrolled(0));
      await warmUp(feed);
      feed.picture('first', { y: 0, first: true });
      await wait(22);
      feed.picture('second', { y: 50 });
      await wait(100);
      expect(names(feed.steps)).toEqual(['second']);
      feed.stop();
    });

    it('waits for the next picture when that is late and the page does not know yet that it scrolled', async () => {
      const feed = setup(() => ({}));
      await warmUp(feed);
      feed.picture('still');
      await wait(300);
      feed.picture('first', { first: true });
      await wait(33);
      const at = Date.now();
      setTimeout(() => feed.timeline.add({ data: 'second', shot: { at, scroll: { x: 0, y: 50 }, view: { width: 1000, height: 500 }, scale: 1 } }), 70);
      await wait(300);
      feed.stop();
      expect(names(feed.steps)).not.toContain('first');
    });

    it('leaves it out while the page scrolls sideways', async () => {
      const feed = setup(() => scrolled(0));
      await warmUp(feed);
      feed.picture('first', { x: 0, first: true });
      await wait(22);
      feed.picture('second', { x: 50 });
      await wait(100);
      expect(names(feed.steps)).toEqual(['second']);
      feed.stop();
    });

    it('judges it like any other when the page does not say how far it is scrolled', async () => {
      const feed = setup(() => ({ ...scrolled(0), scroll: undefined }));
      await warmUp(feed);
      feed.picture('first', { first: true });
      await wait(170);
      expect(names(feed.steps)).toEqual(['first']);
      feed.stop();
    });

    it('repeats the last picture and takes another one when nothing follows', async () => {
      let y = 0;
      const feed = setup(() => scrolled(y));
      await warmUp(feed);
      feed.picture('before', { y: 0 });
      await wait(300);
      feed.refreshes.length = 0;
      feed.picture('first', { y: 0, first: true });
      y = 60;
      await wait(400);
      expect(names(feed.steps)).toEqual(['before']);
      expect(feed.of('hidden')).toEqual([]);
      expect(feed.refreshes).toHaveLength(1);
      feed.picture('again', { y: 60, first: true });
      await wait(170);
      expect(names(feed.steps)).toEqual(['before', 'again']);
      // Nothing is missing any more.
      await wait(1000);
      expect(feed.refreshes).toHaveLength(1);
      feed.stop();
    });

    it('takes another one also when there is nothing private on the page', async () => {
      let y = 0;
      const feed = setup(() => ({ scroll: { x: 0, y }, areas: [] }));
      await warmUp(feed);
      feed.picture('before', { y: 0 });
      await wait(300);
      feed.refreshes.length = 0;
      feed.picture('first', { y: 0, first: true });
      y = 60;
      await wait(400);
      expect(feed.refreshes).toHaveLength(1);
      feed.stop();
    });

    it('shows it when the page stands still again', async () => {
      let y = 0;
      const feed = setup(() => scrolled(y));
      await warmUp(feed);
      y = 60;
      await wait(100);
      feed.picture('first', { y: 60, first: true });
      await wait(170);
      expect(names(feed.steps)).toEqual(['first']);
      feed.stop();
    });

    it('shows it on a still page that counts its position in another way than Chrome', async () => {
      const feed = setup(() => scrolled(0));
      await warmUp(feed);
      feed.picture('first', { y: 90, first: true });
      await wait(170);
      expect(names(feed.steps)).toEqual(['first']);
      feed.stop();
    });

    it('compares positions in the same measure when Chrome enlarges the page', async () => {
      let y = 0;
      const feed = setup(() => ({ ...scrolled(y), viewport: { width: 500, height: 250 }, browserZoom: 2 }));
      await warmUp(feed);
      y = 60;
      await wait(100);
      feed.picture('first', { y: 120, first: true });
      await wait(170);
      expect(names(feed.steps)).toEqual(['first']);
      feed.stop();
    });
  });

  it('takes a fresh picture when the window changed size and Chrome sent none', async () => {
    let width = 1000;
    const feed = setup(() => ({ viewport: { width, height: 500 } }));
    await warmUp(feed);
    feed.picture('a');
    await wait(300);
    expect(feed.refreshes).toEqual([]);
    width = 700;
    await wait(400);
    expect(feed.refreshes.length).toBeGreaterThanOrEqual(1);
    feed.stop();
  });

  it('does not keep asking for pictures that would be hidden for the same reason', async () => {
    const feed = setup(undefined, (regions) => ({ ...regions, expectedDocumentKey: 'another page' }));
    await warmUp(feed);
    feed.picture('a');
    await wait(1500);
    expect(feed.of('hidden').at(-1)).toMatchObject({ reason: 'Masks belong to another page' });
    expect(feed.refreshes.length).toBeLessThanOrEqual(1);
    feed.stop();
  });

  it('waits a moment for a new page, then says that the page does not report', async () => {
    let answers = true;
    const feed = setup(() => (answers ? {} : undefined));
    await warmUp(feed);
    feed.picture('old page');
    await wait(100);
    answers = false;
    feed.picture('new page');
    await wait(100);
    expect(names(feed.steps)).toEqual(['old page']);
    expect(feed.of('hidden').at(-1)).toMatchObject({ reason: 'Waiting for page positions' });
    await wait(1200);
    expect(feed.of('hidden').at(-1)).toMatchObject({ reason: 'Page did not report private regions' });
    feed.stop();
  });

  it('never shows a new page with the masks of the old one', async () => {
    let page = 'old';
    const feed = setup(() => ({ documentKey: page, areas: page === 'old' ? [] : report().areas }));
    await warmUp(feed);
    page = 'new';
    feed.picture('new page');
    await wait(60);
    expect(names(feed.steps)).toEqual([]);
    // Known well enough a moment later.
    await wait(200);
    expect(feed.refreshes).toHaveLength(1);
    feed.picture('fresh');
    await wait(60);
    expect(names(feed.steps)).toEqual(['fresh']);
    expect(feed.leaks()).toBe(0);
    feed.stop();
  });

  it('does not trust a picture when the page could not answer around it', async () => {
    const asked: number[] = [];
    let failing = false;
    const feed = setup((now) => { asked.push(now); return failing ? undefined : {}; });
    await warmUp(feed);
    // The picture is taken just before a question that fails; the next one is answered again.
    const last = asked.at(-1)!;
    while (asked.at(-1) === last) await wait(1);
    await wait(asked.at(-1)! + 95 - Date.now());
    feed.picture('doubtful');
    failing = true;
    await wait(12);
    failing = false;
    await wait(100);
    expect(names(feed.steps)).toEqual([]);
    expect(feed.of('hidden')[0]).toMatchObject({ reason: 'Waiting for page positions' });
    feed.stop();
  });

  it('is black at once when the page cannot say where its private areas are', async () => {
    let refused = false;
    const feed = setup(undefined, (regions) => (refused ? { refused } : regions));
    await warmUp(feed);
    feed.picture('a');
    await wait(100);
    refused = true;
    await wait(200);
    expect(feed.of('hidden')[0]).toMatchObject({ reason: 'Page did not report private regions' });
    feed.picture('b');
    await wait(100);
    refused = false;
    // The old picture does not come back: private areas may have been added meanwhile.
    const before = feed.of('same').length;
    await wait(300);
    expect(feed.of('same')).toHaveLength(before);
    expect(names(feed.steps)).toEqual(['a']);
    expect(feed.refreshes.length).toBeGreaterThanOrEqual(1);
    feed.picture('c');
    await wait(100);
    expect(names(feed.steps)).toEqual(['a', 'c']);
    feed.stop();
  });

  it('keeps showing a page that hangs and draws nothing new', async () => {
    let answers = true;
    const feed = setup(() => (answers ? {} : undefined));
    await warmUp(feed);
    feed.picture('a');
    await wait(100);
    answers = false;
    await wait(3000);
    // The screen has not changed, and this picture is already covered where it must be.
    expect(feed.of('hidden')).toEqual([]);
    expect(feed.of('same').length).toBeGreaterThan(80);
    feed.stop();
  });

  it('never repeats a picture that was hidden in between', async () => {
    const feed = setup(undefined, (regions) => ({ ...regions, covered: false }));
    await warmUp(feed);
    feed.picture('a');
    await wait(100);
    feed.timeline.setVisible(false);
    await wait(600);
    feed.steps.length = 0;
    // Shown again, but Chrome has not sent a picture yet.
    feed.timeline.setVisible(true);
    await wait(500);
    expect(feed.of('same')).toEqual([]);
    expect(feed.refreshes.length).toBeGreaterThanOrEqual(1);
    feed.stop();
  });

  it('ends when Chrome no longer sends pictures of the tab', async () => {
    let live = true;
    const feed = setup(undefined, (regions) => ({ ...regions, live }));
    await warmUp(feed);
    feed.picture('a');
    await wait(100);
    live = false;
    await wait(200);
    expect(feed.steps.at(-1)).toEqual({ kind: 'ended' });
  });

  it('asks for a first picture when none came by itself', async () => {
    const feed = setup();
    void feed.consume();
    await wait(600);
    expect(feed.refreshes.length).toBeGreaterThanOrEqual(1);
    feed.picture('a');
    await wait(60);
    expect(names(feed.steps)).toEqual(['a']);
    feed.stop();
  });

  it('is black while another tab is shown, and continues when the user is back', async () => {
    const feed = setup(undefined, (regions) => ({ ...regions, covered: false }));
    await warmUp(feed);
    feed.picture('a');
    await wait(100);
    feed.timeline.setVisible(false);
    await wait(300);
    expect(feed.of('hidden').at(-1)).toMatchObject({ reason: 'Recorded tab not visible' });
    feed.timeline.setVisible(true);
    feed.picture('b');
    await wait(100);
    expect(names(feed.steps)).toEqual(['a', 'b']);
    feed.stop();
  });

  it('keeps the last picture while only another window covers the page', async () => {
    const feed = setup(undefined, (regions) => ({ ...regions, covered: true }));
    await warmUp(feed);
    feed.picture('a');
    await wait(100);
    feed.timeline.setVisible(false);
    await wait(1000);
    expect(feed.of('hidden')).toEqual([]);
    expect(feed.of('same').length).toBeGreaterThan(25);
    feed.stop();
  });

  it('says so when no picture ever comes', async () => {
    const feed = setup();
    void feed.consume();
    await wait(1500);
    expect(feed.steps[0]).toMatchObject({ kind: 'hidden' });
    feed.stop();
  });

  it('skips pictures that are already late when the video is made as it plays', async () => {
    let slow = false;
    const feed = setup(undefined, async (regions) => {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 400));
      return slow ? { report: { ...regions.report!, at: Date.now() } } : regions;
    });
    void feed.consume(90);
    await wait(200);
    slow = true;
    for (let i = 0; i < 12; i++) {
      feed.picture(String(i));
      await wait(33);
    }
    slow = false;
    await wait(500);
    const shown = names(feed.steps);
    expect(shown.length).toBeLessThan(8);
    expect(shown.at(-1)).toBe('11');
    feed.stop();
  });

  it('keeps only a limited number of pictures when nobody takes them', async () => {
    const feed = setup();
    for (let i = 0; i < 500; i++) {
      feed.picture(String(i));
      await wait(10);
    }
    expect(feed.timeline.waiting).toBeLessThanOrEqual(40);
    feed.stop();
  });

  it('ends with the feed and lets go of every picture', async () => {
    const feed = setup();
    await warmUp(feed);
    feed.picture('a');
    await wait(100);
    feed.timeline.end();
    await wait(10);
    expect(feed.steps.at(-1)).toEqual({ kind: 'ended' });
    expect(feed.leaks()).toBe(0);
  });

  it('goes on when a picture cannot be read', async () => {
    const feed = setup();
    await warmUp(feed);
    const { deps } = feed.timeline as unknown as { deps: { decode: (data: string) => Promise<Image> } };
    const decode = deps.decode;
    deps.decode = async (data) => { if (data === 'broken') throw new Error('broken'); return decode(data); };
    feed.picture('broken');
    await wait(100);
    expect(feed.of('hidden').at(-1)).toMatchObject({ reason: 'Capture error' });
    feed.picture('b');
    await wait(100);
    expect(names(feed.steps)).toEqual(['b']);
    feed.stop();
  });
});
