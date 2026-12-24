// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TypedValues, type TypedValue } from '@/lib/capture/typed';
import { watchTyping } from './typed-fields';

let sent: TypedValue[][];
let stop: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  document.body.innerHTML = '';
});
afterEach(() => {
  stop?.();
  vi.useRealTimers();
});
const watch = () => { stop = watchTyping(document, (values) => sent.push(values)); };
const field = (selector = 'input') => document.querySelector<HTMLInputElement>(selector)!;
function type(el: HTMLElement, value: string) {
  if ('value' in el) el.value = value;
  else el.textContent = value;
  el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
}
const typed = (value: string) => ({ value, settled: false });
const left = (value: string) => ({ value, settled: true });

it('tells what is typed into a private field, before the page itself can send it', () => {
  document.body.innerHTML = '<input name="username"><input name="city">';
  watch();
  let known: unknown;
  field().addEventListener('input', () => { known = sent.flat(); });
  type(field(), 'jan');
  expect(known).toEqual([typed('jan')]);
  type(field('[name=city]'), 'Pune');
  expect(sent.flat()).toEqual([typed('jan')]);
});

it.each([
  ['a click', () => document.querySelector('button')!.click()],
  ['pressing the mouse', () => document.querySelector('button')!.dispatchEvent(new Event('pointerdown', { bubbles: true }))],
  ['Enter', () => field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))],
  ['leaving the field', () => field().dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true }))],
  ['sending the form', () => document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }))],
])('tells every private value at %s, also those Chrome filled in', (_name, happens) => {
  document.body.innerHTML = '<form><input type="email"><input type="password"><input name="city"><input type="checkbox" name="token" checked><button type="button">Go</button></form>';
  watch();
  field('[type=email]').value = 'jane@x.com';
  field('[type=password]').value = 'hunter2';
  field('[name=city]').value = 'Pune';
  happens();
  expect(sent).toEqual([[left('jane@x.com'), left('hunter2')]]);
});

// Some components report a change with every letter, and a click into a field only moves the cursor.
it.each(['pointerdown', 'click', 'change'])('knows that the person is still in a field after a %s in it', (kind) => {
  document.body.innerHTML = '<input name="username"><input type="password">';
  field().focus();
  watch();
  field().value = 'jan';
  field('[type=password]').value = 'hunter2';
  field().dispatchEvent(new Event(kind, { bubbles: true, composed: true }));
  vi.advanceTimersByTime(1);
  expect(sent).toEqual([[typed('jan'), left('hunter2')]]);
});

it('knows that the person has left a field right after a click in it', () => {
  document.body.innerHTML = '<input name="username"><button>Go</button>';
  watch();
  field().focus();
  field().click();
  field().value = 'jane';
  document.querySelector('button')!.focus();
  vi.advanceTimersByTime(1);
  expect(sent).toEqual([[left('jane')]]);
});

it('says nothing at other keys, and nothing twice for one click', () => {
  document.body.innerHTML = '<input type="password"><button>Go</button>';
  watch();
  field().value = 'hunter2';
  field().dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
  expect(sent).toEqual([]);
  const button = document.querySelector('button')!;
  button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  field().dispatchEvent(new Event('focusout', { bubbles: true }));
  button.click();
  vi.advanceTimersByTime(100);
  expect(sent).toHaveLength(1);
  // Later the value counts as fresh again.
  vi.advanceTimersByTime(5000);
  button.click();
  expect(sent).toHaveLength(2);
});

it('tells what was typed before', () => {
  document.body.innerHTML = '<input type="password">';
  field().value = 'hunter2';
  watch();
  expect(sent).toEqual([[left('hunter2')]]);
});

it('tells a value that the page completes itself, as after a click on a suggestion', () => {
  document.body.innerHTML = '<input name="username"><button>jane.example</button>';
  watch();
  type(field(), 'jan');
  document.querySelector('button')!.addEventListener('click', () => { field().value = 'jane.example'; });
  document.querySelector('button')!.click();
  vi.advanceTimersByTime(1);
  expect(sent).toEqual([[typed('jan')], [left('jan')], [left('jane.example')]]);
});

it('finds a field inside a component, and one the page has renamed or removed', () => {
  document.body.innerHTML = '<div></div><input name="username" id="a"><button>Go</button>';
  const root = document.querySelector('div')!.attachShadow({ mode: 'open' });
  root.innerHTML = '<input type="password">';
  watch();
  type(root.querySelector('input')!, 'hunter2');
  type(field('#a'), 'jane');
  field('#a').name = 'x';
  field('#a').remove();
  document.querySelector('button')!.click();
  expect(sent.at(-1)).toEqual([left('hunter2'), left('jane')]);
  vi.advanceTimersByTime(5000);
  document.querySelector('button')!.click();
  expect(sent.at(-1)).toEqual([left('hunter2')]);
});

it('reads a box that is no form field, and a part that is marked as private', () => {
  document.body.innerHTML = '<div contenteditable aria-label="Username"></div><section data-sr-redact><textarea></textarea></section>';
  watch();
  type(document.querySelector('div')!, 'jane');
  type(document.querySelector('textarea')!, 'my notes');
  expect(sent).toEqual([[typed('jane')], [typed('my notes')]]);
});

it('joins a code that has a box for each character', () => {
  document.body.innerHTML = '<div><input name="otp1" maxlength="1"><input name="otp2" maxlength="1"><input name="otp3" maxlength="1"></div><button>Go</button>';
  watch();
  document.querySelectorAll('input').forEach((box, i) => { box.value = String(i + 4); });
  document.querySelector('button')!.click();
  expect(sent.flat()).toContainEqual(left('456'));
});

it('knows such a code before the last box is left: a page can send it by itself', () => {
  document.body.innerHTML = '<div><input maxlength="1"><input maxlength="1"><input maxlength="1"><input maxlength="1"></div>';
  watch();
  document.querySelectorAll('input').forEach((box, i) => type(box, String(i + 4)));
  expect(sent.at(-1)).toEqual([typed('4567')]);
});

it('redacts a code in box order, even when the second digit was entered first and the first was corrected', () => {
  document.body.innerHTML = '<span><input maxlength="1"></span>'.repeat(6) + '<button>Verify</button>';
  const boxes = document.querySelectorAll('input');
  const known = new TypedValues();
  stop = watchTyping(document, (values) => known.add(values, Date.now()));
  for (const i of [1, 0, 2, 3, 4, 5]) type(boxes[i]!, '895846'[i]!);
  // The page can verify the code immediately on input.
  expect(known.clean('/verify?q=895846', Date.now())).toBe('/verify?q=«redacted»');
  type(boxes[0]!, '3');
  document.querySelector('button')!.click();
  expect(known.settled).toContain('395846');
  expect(known.clean('/verify?q=395846', Date.now())).toBe('/verify?q=«redacted»');
});

it('keeps codes on separate forms apart, including a digit filled in by the browser', () => {
  document.body.innerHTML = ('<form>' + '<input maxlength="1">'.repeat(4) + '</form>').repeat(2) + '<button>Verify</button>';
  const boxes = document.querySelectorAll('input');
  watch();
  boxes[1]!.value = '8';
  for (const i of [0, 2, 3, 4, 5, 6, 7]) type(boxes[i]!, '38597264'[i]!);
  expect(sent).toContainEqual([typed('3859')]);
  expect(sent.at(-1)).toEqual([typed('7264')]);
  document.querySelector('button')!.click();
  expect(sent.at(-1)).toContainEqual(left('3859'));
  expect(sent.at(-1)).toContainEqual(left('7264'));
});

it('leaves a one-letter user name out of a code on the same form', () => {
  document.body.innerHTML = '<form><input name="username">' + '<input maxlength="1">'.repeat(4) + '<button type="button">Verify</button></form>';
  watch();
  type(field(), 'x');
  document.querySelectorAll<HTMLInputElement>('[maxlength]').forEach((box, i) => type(box, String(i + 3)));
  expect(sent.at(-1)).toEqual([typed('3456')]);
  document.querySelector('button')!.click();
  expect(sent.at(-1)).toContainEqual(left('3456'));
});

it('leaves out the name of the site itself', () => {
  document.body.innerHTML = '<input name="username"><button>Go</button>';
  watch();
  type(field(), location.hostname);
  document.querySelector('button')!.click();
  expect(sent).toEqual([]);
});

it('stops', () => {
  document.body.innerHTML = '<input type="password">';
  watch();
  stop();
  type(field(), 'hunter2');
  field().click();
  expect(sent).toEqual([]);
});
