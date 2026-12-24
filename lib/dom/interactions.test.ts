// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import interactions from '@/entrypoints/interactions.content';
import { onContentMessage, sendMessage } from '@/lib/messaging';

vi.mock('@/lib/messaging', () => ({
  onContentMessage: vi.fn(),
  sendMessage: vi.fn(async () => ({ active: false })),
}));

let receive: Parameters<typeof onContentMessage>[0];
beforeAll(async () => {
  await interactions.main({} as NonNullable<Parameters<typeof interactions.main>[0]>);
  receive = vi.mocked(onContentMessage).mock.calls[0]![0];
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(sendMessage).mockClear();
  receive({ kind: 'content/setActive', active: true });
});
afterEach(() => {
  receive({ kind: 'content/setActive', active: false });
  document.getSelection()!.removeAllRanges();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

/** What was recorded, without what the background is told only to keep it out of everything. */
const recorded = () => vi.mocked(sendMessage).mock.calls.map(([message]) => message).filter((message) => message.kind === 'capture/event');

function select(selector: string) {
  const range = document.createRange();
  range.selectNodeContents(document.querySelector(selector)!);
  document.getSelection()!.addRange(range);
  document.dispatchEvent(new Event('selectionchange'));
  vi.advanceTimersByTime(600);
}

it.each([
  '<input type="email" aria-controls="opts"><ul id="opts"><li><span>privateUser</span></li></ul>',
  '<div contenteditable aria-label="Username"><span>privateUser</span></div>',
  '<div contenteditable="false" aria-label="Password"><span>privateUser</span></div>',
  '<span>before <i data-sr-redact>privateUser</i> after</span>',
])('skips private selections, including ranges that cross a masked region (%s)', html => {
  document.body.innerHTML = html;
  select('span');
  expect(recorded()).toEqual([]);
});

it('keeps public text selections next to a private region', () => {
  document.body.innerHTML = '<span>public</span><span data-sr-redact>privateUser</span>';
  select('span');
  expect(vi.mocked(sendMessage).mock.calls[0]?.[0]).toMatchObject({
    event: { type: 'text-select', payload: { text: 'public' } },
  });
});

it('drops text typed during a pause that was not sent before the recording went on', () => {
  document.body.innerHTML = '<input>';
  const input = document.querySelector('input')!;
  const type = (value: string) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  type('during');
  receive({ kind: 'content/setActive', active: true, resumed: true });
  vi.advanceTimersByTime(1000);
  expect(sendMessage).not.toHaveBeenCalled();
  type('after');
  vi.advanceTimersByTime(1000);
  expect(vi.mocked(sendMessage).mock.calls[0]?.[0]).toMatchObject({
    event: { type: 'input', payload: { value: 'after' } },
  });
});

it('protects form values, clicks and scroll selectors inside an opted-out region', () => {
  document.body.innerHTML = '<section data-sr-redact id="privateUser"><input value="privateUser"></section>';
  const input = document.querySelector('input')!;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.click();
  document.querySelector('section')!.dispatchEvent(new Event('scroll'));
  vi.advanceTimersByTime(1000);
  const messages = recorded();
  expect(messages).toHaveLength(3);
  expect(messages[0]).toMatchObject({ event: { type: 'input', payload: { redacted: true } } });
  expect(JSON.stringify(messages)).not.toContain('privateUser');
});

it('keeps a debounced input private when the page removes it before capture', () => {
  document.body.innerHTML = '<section data-sr-redact><input value="privateUser"></section>';
  const input = document.querySelector('input')!;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.remove();
  vi.advanceTimersByTime(1000);
  expect(JSON.stringify(recorded())).not.toContain('privateUser');
});

// Chrome reports a selection inside a text box as an empty range on the box's
// parent, while the selected text itself is the typed value.
function selectInBox(selector: string) {
  const box = document.querySelector<HTMLInputElement>(selector)!;
  box.focus();
  const range = document.createRange();
  range.setStart(box.parentNode!, 0);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  vi.spyOn(selection, 'toString').mockReturnValue(box.value);
  document.dispatchEvent(new Event('selectionchange'));
  vi.advanceTimersByTime(600);
  vi.mocked(selection.toString).mockRestore();
}

it.each([
  '<input type="email" value="privateUser">',
  '<input name="cardnumber" value="privateUser">',
  '<textarea aria-label="Seed phrase">privateUser</textarea>',
  '<div data-sr-redact><input value="privateUser"></div>',
])('skips text selected inside a private box (%s)', html => {
  document.body.innerHTML = `<form>${html}</form>`;
  selectInBox('input,textarea');
  expect(recorded()).toEqual([]);
});

it('keeps text selected inside an ordinary box', () => {
  document.body.innerHTML = '<form><input name="city" value="Pune"></form>';
  selectInBox('input');
  expect(vi.mocked(sendMessage).mock.calls[0]?.[0]).toMatchObject({
    event: { type: 'text-select', payload: { text: 'Pune', descriptor: { name: 'city' } } },
  });
});

function press(selector: string, init: KeyboardEventInit) {
  const element = document.querySelector<HTMLElement>(selector)!;
  element.focus();
  element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }));
  return recorded().filter((message) => message.kind === 'capture/event' && message.event.type === 'key');
}

// On a Mac, Option types characters such as @, [ and €.
it.each([{ key: '@', altKey: true }, { key: 'Dead', altKey: true }, { key: '€', altKey: true, shiftKey: true }])(
  'does not record a character typed with Option in a box (%o)', init => {
    document.body.innerHTML = '<input type="password"><textarea></textarea>';
    expect(press('input', init)).toHaveLength(0);
    expect(press('textarea', init)).toHaveLength(0);
  });

it('does not record a character typed with Ctrl+Alt in a private box', () => {
  document.body.innerHTML = '<input type="password">';
  expect(press('input', { key: '@', altKey: true, ctrlKey: true })).toHaveLength(0);
});

it.each([{ key: 'k', ctrlKey: true }, { key: 'Enter' }, { key: 'ArrowLeft', altKey: true }])(
  'still records the shortcut %o in a box', init => {
    document.body.innerHTML = '<input name="city">';
    expect(press('input', init)).toHaveLength(1);
  });

it('still records an Option shortcut outside a box', () => {
  document.body.innerHTML = '<button>Go</button>';
  expect(press('button', { key: '˚', altKey: true })).toHaveLength(1);
});

it('does not record the name of a clicked suggestion after focus moved to it', () => {
  document.body.innerHTML = '<input type="email"><ul role="listbox"><li id="privateUser" role="option" tabindex="-1">privateUser</li></ul>';
  document.querySelector('input')!.focus();
  const option = document.querySelector('li')!;
  option.focus();
  option.click();
  expect(JSON.stringify(recorded())).not.toContain('privateUser');
});

it('does not record an Option character typed inside a closed component', () => {
  document.body.innerHTML = '<x-login></x-login>';
  const host = document.querySelector<HTMLElement>('x-login')!;
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<input type="password">';
  const box = root.querySelector('input')!;
  box.focus();
  box.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, composed: true, key: '@', altKey: true }));
  expect(JSON.stringify(recorded())).not.toContain('@');
});

it('records hovering on a page that loaded after the recording had started', async () => {
  document.body.innerHTML = '<button>Menu</button>';
  delete (window as { __srInteractions?: boolean }).__srInteractions;
  vi.mocked(sendMessage).mockResolvedValueOnce({ active: true, recorded: true, annotating: false, pointing: false, micOn: false, hoverDwellMs: 700 });
  await interactions.main({} as NonNullable<Parameters<typeof interactions.main>[0]>);
  await vi.advanceTimersByTimeAsync(0);
  document.querySelector('button')!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
  vi.advanceTimersByTime(700);
  vi.mocked(onContentMessage).mock.lastCall![0]({ kind: 'content/setActive', active: false });
  expect(vi.mocked(sendMessage).mock.lastCall?.[0]).toMatchObject({
    kind: 'capture/event', event: { type: 'hover', payload: { dwellMs: 700 } },
  });
});

it('only tells what is typed into private fields while the recording is paused', async () => {
  receive({ kind: 'content/setActive', active: false });
  vi.mocked(sendMessage).mockResolvedValueOnce({ active: false, recorded: true, annotating: false, pointing: false, micOn: false });
  delete (window as { __srInteractions?: boolean }).__srInteractions;
  await interactions.main({} as never);
  const paused = vi.mocked(onContentMessage).mock.lastCall![0];
  vi.mocked(sendMessage).mockClear();
  document.body.innerHTML = '<input type="email" value="jane@x.com"><button>Go on</button>';
  document.querySelector('button')!.click();
  vi.advanceTimersByTime(1000);
  const messages = () => vi.mocked(sendMessage).mock.calls.map(([message]) => message);
  expect(messages()).toMatchObject([{ kind: 'capture/typed', values: [{ value: 'jane@x.com', settled: true }] }]);
  paused({ kind: 'content/setActive', active: false });
  document.querySelector('button')!.click();
  expect(messages()).toHaveLength(1);
});

it('tells the background what is typed into a private field, and stops with the recording', () => {
  document.body.innerHTML = '<input type="email"><input name="city" value="Pune">';
  const box = document.querySelector('input')!;
  const type = (value: string) => {
    box.value = value;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    return vi.mocked(sendMessage).mock.calls.map(([message]) => message).filter((message) => message.kind === 'capture/typed');
  };
  expect(type('jan')).toEqual([{ kind: 'capture/typed', values: [{ value: 'jan', settled: false }], at: Date.now() }]);
  receive({ kind: 'content/setActive', active: false });
  expect(type('jane')).toHaveLength(1);
});
