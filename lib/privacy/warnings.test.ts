// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Area, PrivateArea } from './mask-plan';
import { clearRegionCache, collectRegions, selectionOf } from './regions';

// "Please include an '@' in the email address. 'jane.doe' is missing an '@'." Chrome draws this
// beside the field, and it repeats what was typed. No element of the page shows that it is there.

/** jsdom's window. */
const WIDTH = 1024, HEIGHT = 768;
/** The length of Chrome's own text. */
const TEXT = "Please include an '@' in the email address. 'jane.doe' is missing an '@'.";

function placed<T extends Element>(element: T, x: number, y: number, width: number, height: number): T {
  element.getBoundingClientRect = () => new DOMRect(x, y, width, height);
  element.getClientRects = () => [new DOMRect(x, y, width, height)] as unknown as DOMRectList;
  return element;
}

const covered = (): PrivateArea[] => collectRegions(document, []).areas;
const covers = (areas: Area[], x: number, y: number) =>
  areas.some((a) => a.x <= x && a.y <= y && a.x + a.width > x && a.y + a.height > y);

const drawn = () => new Promise((done) => requestAnimationFrame(done));

/** As Chrome does when a form is sent: it tells the page, and unless that says no it goes to the field and warns. */
async function warn(field: HTMLInputElement): Promise<void> {
  if (field.dispatchEvent(new Event('invalid', { cancelable: true }))) field.focus();
  await drawn();
}

function field(html: string, x = 400, y = 200): HTMLInputElement {
  document.body.innerHTML = html;
  const input = placed(document.querySelector('input')!, x, y, 200, 20);
  Object.defineProperty(input, 'validationMessage', { configurable: true, get: () => (input.validity.customError ? 'No such person: ' + input.value : TEXT) });
  collectRegions(document, []); // the recording runs
  return input;
}

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', class {
    getContext = () => ({ font: '', measureText: (text: string) => ({ width: text.length * 6 }) });
  });
});
afterEach(() => {
  clearRegionCache(document);
  (document.activeElement as HTMLElement | null)?.blur();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Chrome's own warning about a private field", () => {
  it('is covered below the field, half as wide as the window', async () => {
    const mail = field('<input type="email" value="jane.doe">');
    expect(covers(covered(), 500, 230)).toBe(false);
    await warn(mail);
    const areas = covered();
    // It is centred on the field: at most 512 pixels wide here, and one line high.
    for (const x of [245, 500, 755]) for (const y of [221, 275]) expect(covers(areas, x, y), `${x},${y}`).toBe(true);
    expect(areas).toHaveLength(1);
    // Not more of the page than that.
    for (const [x, y] of [[500, 190], [500, 300], [200, 250], [800, 250]] as const) expect(covers(areas, x, y), `${x},${y}`).toBe(false);
  });

  it('stays covered while the person types on, and until it has faded away', async () => {
    const mail = field('<input type="email" value="jane.doe">');
    await warn(mail);
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    mail.value = 'jane.doex';
    vi.advanceTimersByTime(20_000);
    expect(covers(covered(), 500, 260)).toBe(true);
    mail.value = 'jane.doe@example.com';
    expect(covers(covered(), 500, 260)).toBe(true);
    vi.advanceTimersByTime(140);
    expect(covers(covered(), 500, 260)).toBe(true);
    vi.advanceTimersByTime(200);
    expect(covers(covered(), 500, 260)).toBe(false);
    // It does not come back by itself.
    mail.value = 'jane.doe@';
    expect(covers(covered(), 500, 260)).toBe(false);
  });

  it('is gone a moment after the person left the field', async () => {
    const mail = field('<input type="email" value="jane.doe">');
    await warn(mail);
    covered();
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    mail.blur();
    expect(covers(covered(), 500, 260)).toBe(true);
    vi.advanceTimersByTime(300);
    expect(covers(covered(), 500, 260)).toBe(false);
    mail.focus();
    expect(covers(covered(), 500, 260)).toBe(false);
  });

  it('stays readable as long as it cannot repeat what was typed', async () => {
    const mail = field('<input type="email" required>');
    await warn(mail);
    expect(covers(covered(), 500, 260)).toBe(false);
    // Chrome changes its text while the person types.
    mail.value = 'jane';
    expect(covers(covered(), 500, 260)).toBe(true);
  });

  it("is covered when it is the page's own text", async () => {
    const code = field('<input autocomplete="one-time-code" value="123456">');
    code.setCustomValidity('123456 is wrong');
    await warn(code);
    expect(covers(covered(), 500, 260)).toBe(true);
  });

  it('is not expected when the page shows its own, or only checks the field', async () => {
    const mail = field('<input type="email" value="jane.doe">');
    mail.addEventListener('invalid', (event) => event.preventDefault());
    mail.focus();
    await warn(mail);
    expect(covers(covered(), 500, 260)).toBe(false);
    // `checkValidity()`: Chrome does not go to the field.
    const other = field('<input type="email" value="jane.doe"><button>');
    document.querySelector('button')!.focus();
    other.dispatchEvent(new Event('invalid', { cancelable: true }));
    await drawn();
    other.focus();
    expect(covers(covered(), 500, 260)).toBe(false);
  });

  it('is left alone for a field that is not private', async () => {
    const amount = field('<input type="number" name="amount" value="1.5">');
    await warn(amount);
    expect(covered()).toEqual([]);
  });

  it('is covered above a field at the bottom of the window', async () => {
    const mail = field('<input type="email" value="jane.doe">', 400, HEIGHT - 30);
    await warn(mail);
    const areas = covered();
    for (const x of [245, 755]) for (const y of [HEIGHT - 85, HEIGHT - 31, HEIGHT - 5]) expect(covers(areas, x, y), `${x},${y}`).toBe(true);
  });

  it('is covered where it is pushed in from the edges of the window', async () => {
    const left = field('<input type="email" value="jane.doe">', 0);
    await warn(left);
    expect(covers(covered(), 511, 260)).toBe(true);
    left.blur();
    const right = field('<input type="email" value="jane.doe">', WIDTH - 200);
    await warn(right);
    // It is narrow there, so its text takes more lines.
    for (const y of [221, 310]) for (const x of [WIDTH - 330, WIDTH - 1]) expect(covers(covered(), x, y), `${x},${y}`).toBe(true);
  });

  it('is higher for a long text, and for one with several lines', async () => {
    const code = field('<input autocomplete="one-time-code">');
    code.value = 'x'.repeat(300);
    code.setCustomValidity('wrong');
    await warn(code);
    expect(covers(covered(), 500, 220 + 40 + 4 * 17)).toBe(true);
    Object.defineProperty(code, 'validationMessage', { value: 'a\nb\nc\nd\ne' });
    expect(covers(covered(), 500, 220 + 40 + 4 * 17)).toBe(true);
  });

  it('is not cut off by the box that the field scrolls in, and can stay in place when the page scrolls', async () => {
    document.body.innerHTML = '<div style="overflow-x: auto; overflow-y: auto; display: block"><input type="email" value="jane.doe"></div>';
    placed(document.querySelector('div')!, 300, 100, 400, 130);
    const mail = placed(document.querySelector('input')!, 400, 200, 200, 20);
    const before = covered()[0]!;
    expect(before.clip).toBeDefined();
    await warn(mail);
    const after = covered()[0]!;
    expect(after.clip).toBeUndefined();
    expect(after.pinned).toBe(true);
    expect(covers([after], 500, 260)).toBe(true);
  });

  it('is gone when its field has left the screen, and does not come back with it', async () => {
    const mail = field('<input type="email" value="jane.doe">');
    await warn(mail);
    expect(covers(covered(), 500, 260)).toBe(true);
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    placed(mail, 400, -40, 200, 20);
    // It fades away where it was.
    expect(covers(covered(), 500, 260)).toBe(true);
    vi.advanceTimersByTime(300);
    expect(covers(covered(), 500, 10)).toBe(false);
    placed(mail, 400, 200, 200, 20);
    expect(covers(covered(), 500, 260)).toBe(false);
  });

  it('was there, also when the person has left the field before anything was measured', async () => {
    const mail = field('<input type="email" value="jane.doe">');
    await warn(mail);
    mail.blur();
    expect(covers(covered(), 500, 260)).toBe(true);
  });

  it('is covered for a field inside a component', async () => {
    document.body.innerHTML = '<my-login></my-login>';
    const root = placed(document.querySelector('my-login')!, 300, 100, 400, 200).attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="email" value="jane.doe">';
    const mail = placed(root.querySelector('input')!, 400, 200, 200, 20);
    collectRegions(document, []);
    await warn(mail);
    expect(covers(covered(), 500, 260)).toBe(true);
  });

  it('is covered for a field in a part that the page or the user masked', async () => {
    document.body.innerHTML = '<section data-sr-redact><input name="team"></section>';
    placed(document.querySelector('section')!, 300, 100, 400, 125);
    const team = placed(document.querySelector('input')!, 400, 200, 200, 20);
    team.value = 'red';
    team.setCustomValidity('red is taken');
    collectRegions(document, []);
    await warn(team);
    expect(covers(covered(), 500, 260)).toBe(true);
    team.blur();

    const other = field('<main><input name="team" value="red"><p>Text</p></main>');
    other.setCustomValidity('red is taken');
    await warn(other);
    expect(covered()).toEqual([]);
    expect(covers(collectRegions(document, [selectionOf(document, other)]).areas, 500, 260)).toBe(true);
    expect(covers(collectRegions(document, [selectionOf(document, placed(document.querySelector('p')!, 400, 500, 200, 20))]).areas, 500, 260)).toBe(false);
  });

  it("sticks out of a frame of the page's own site", async () => {
    document.body.innerHTML = '<iframe></iframe>';
    const frame = placed(document.querySelector('iframe')!, 300, 100, 400, 125);
    frame.contentDocument!.body.innerHTML = '<input type="email" value="jane.doe">';
    const mail = placed(frame.contentDocument!.querySelector('input')!, 20, 100, 100, 20);
    expect(covers(covered(), 370, 260)).toBe(false);
    mail.focus();
    await warn(mail);
    const areas = covered();
    // The field is 320 to 420 pixels from the left edge of the page.
    for (const x of [115, 625]) expect(covers(areas, x, 275), `${x}`).toBe(true);
    expect(areas).toHaveLength(1);
  });
});
