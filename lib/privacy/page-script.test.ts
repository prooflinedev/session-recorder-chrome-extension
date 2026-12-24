// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import privacy from '@/entrypoints/privacy.content';
import { clearRegionCache } from './regions';

vi.mock('@/lib/messaging', () => ({ onContentMessage: vi.fn(), sendMessage: vi.fn(async () => ({ ok: true })) }));

type Listener = (msg: unknown, sender: unknown, reply: (answer: unknown) => void) => unknown;
type Report = { documentKey: string; at: number; frame?: number; areas: { x: number; y: number; width: number; height: number }[] };
type Answer = { report?: Report; notes?: Report[]; refused?: boolean };
let ask: (msg: unknown) => Promise<Answer>;
/** Runs the page's next frame, which began at this time of `performance.now()`. */
let draw: (began?: number) => void;

beforeEach(async () => {
  let listener: Listener | undefined;
  vi.stubGlobal('chrome', { runtime: { onMessage: { addListener: (l: Listener) => { listener = l; } } } });
  // A page without https has no randomUUID.
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const waiting = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { waiting.set(++id, callback); return id; });
  vi.stubGlobal('cancelAnimationFrame', (frame: number) => { waiting.delete(frame); });
  draw = (began = performance.now()) => {
    const callbacks = [...waiting.values()];
    waiting.clear();
    for (const callback of callbacks) callback(began);
  };
  delete (globalThis as { __prooflineVisualPrivacy?: boolean }).__prooflineVisualPrivacy;
  await privacy.main({} as never);
  ask = (msg) => new Promise((resolve) => {
    // Chrome drops an answer that comes later, unless it is told to wait.
    let waits: unknown = true;
    waits = listener!(msg, {}, (reply) => { if (waits === true) resolve(reply as Answer); });
  });
});
afterEach(() => {
  clearRegionCache(document);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
/** Asks where the private regions are, and lets the page draw. */
async function regions(more = {}): Promise<Answer> {
  const answer = ask({ kind: 'privacy/regions', ...more });
  draw();
  return answer;
}

const rect = (x: number, y: number, width: number, height: number) =>
  () => ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height }) as DOMRect;

it('answers on a page without https too', async () => {
  document.body.innerHTML = '<input type="password">';
  document.querySelector('input')!.getBoundingClientRect = rect(10, 20, 100, 30);
  const { report } = await regions();
  expect(report?.areas).toMatchObject([{ x: 10, y: 20, width: 100, height: 30 }]);
  expect(report?.documentKey).toMatch(/\S/);
});

// Chrome shows a page as it was last drawn, however much its scripts have changed since.
describe('saying where private regions are', () => {
  let field: HTMLElement;
  beforeEach(() => {
    document.body.innerHTML = '<input type="password">';
    field = document.querySelector('input')!;
    field.getBoundingClientRect = rect(10, 20, 100, 30);
  });
  const hide = (hidden: boolean) => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
    document.dispatchEvent(new Event('visibilitychange'));
  };

  it('waits until the page draws, and tells when that began', async () => {
    const answer = ask({ kind: 'privacy/regions' });
    // A script is busy meanwhile, and moves the field.
    field.getBoundingClientRect = rect(10, 200, 100, 30);
    const before = Date.now();
    draw(performance.now() - 300);
    const { report } = await answer;
    expect(report!.areas).toMatchObject([{ y: 200 }]);
    expect(report!.at).toBeGreaterThanOrEqual(before);
    expect(Math.abs(report!.frame! - (before - 300))).toBeLessThan(50);
  });

  it('answers at once while it is hidden: it draws nothing then', async () => {
    hide(true);
    const { report } = await ask({ kind: 'privacy/regions' });
    expect(report!.areas).toHaveLength(1);
    expect(report!.frame).toBeUndefined();
  });

  it('does not keep a question waiting when it is hidden meanwhile, and answers it once', async () => {
    const answer = ask({ kind: 'privacy/regions' });
    hide(true);
    expect((await answer).report!.frame).toBeUndefined();
    hide(false);
    expect((await regions()).report!.frame).toBeDefined();
  });

  it('tells what it noted since the last answer once, also within the same millisecond', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const first = (await regions({ since: 0 })).report!;
    field.remove();
    await new Promise((resolve) => setTimeout(resolve));
    const { report, notes } = await regions({ since: first.at });
    expect(notes!.map((note) => [note.areas.length, note.frame])).toEqual([[0, undefined]]);
    expect(notes![0]!.at).toBeGreaterThan(first.at);
    expect(report!.at).toBeGreaterThan(notes![0]!.at);
    expect((await regions({ since: report!.at })).notes).toEqual([]);
  });
});

describe('drawing a mask on a page that is shorter than the window', () => {
  const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

  it.each([
    ['inside the page', { x: 20, y: 85 }, { x: 120, y: 115 }],
    ['down into the empty part below it', { x: 20, y: 85 }, { x: 120, y: 230 }],
    ['from the margin beside it', { x: 4, y: 85 }, { x: 120, y: 115 }],
  ])('covers what was drawn %s, not the whole page', async (_name, from, to) => {
    document.body.innerHTML = '<h1>Invoice</h1><p>Jane Doe</p>';
    const page = document.documentElement, name = document.querySelector('p')!;
    page.getBoundingClientRect = rect(0, 0, 1000, 200);
    document.body.getBoundingClientRect = rect(8, 8, 984, 184);
    document.querySelector('h1')!.getBoundingClientRect = rect(8, 8, 984, 60);
    name.getBoundingClientRect = rect(8, 80, 984, 40);
    document.elementsFromPoint = (x, y) => [name, document.body, page].filter((el) => {
      const r = el.getBoundingClientRect();
      return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    });
    const target = document.elementsFromPoint(from.x, from.y)[0]!;
    const fire = (type: string, { x, y }: typeof from) =>
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    const drawn = [from.x, from.y, to.x - from.x, to.y - from.y] as const;

    await ask({ kind: 'privacy/pick', rectangle: true });
    fire('pointerdown', from);
    // The outline that shows what is drawn lies over the page.
    (page.lastElementChild as HTMLElement).getBoundingClientRect = rect(...drawn);
    fire('pointermove', to);
    fire('pointerup', to);
    await settled();
    const [x, y, width, height] = drawn;
    expect((await regions()).report?.areas).toMatchObject([{ x, y, width, height }]);
    await ask({ kind: 'privacy/clear' });
  });
});
