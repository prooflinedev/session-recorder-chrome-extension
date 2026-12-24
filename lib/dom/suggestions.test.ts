// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isPrivateSuggestion, privateSuggestionLists, trackFocus } from './suggestions';

// jsdom has no layout: every element gets its box from `data-box="x y width height"`.
const boxOf = (el: Element) => {
  const [x = 0, y = 0, width = 0, height = 0] = (el.getAttribute('data-box') ?? '').split(' ').map(Number);
  return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height } as DOMRect;
};
const everything = (root: ParentNode): Element[] =>
  [...root.querySelectorAll('*')].flatMap((el) => [el, ...(el.shadowRoot ? everything(el.shadowRoot) : [])]);
const original = { rect: Element.prototype.getBoundingClientRect, rects: Element.prototype.getClientRects };
let stop: (() => void) | undefined;

beforeEach(() => {
  Element.prototype.getBoundingClientRect = function () { return boxOf(this); };
  Element.prototype.getClientRects = function () { return (this.hasAttribute('data-box') ? [boxOf(this)] : []) as unknown as DOMRectList; };
  const at = (x: number, y: number) => everything(document).filter((el) => {
    const { left, right, top, bottom, width } = boxOf(el);
    return width > 0 && x >= left && x < right && y >= top && y < bottom;
  }).reverse();
  document.elementsFromPoint = at;
  ShadowRoot.prototype.elementsFromPoint = at;
  Object.defineProperty(document.documentElement, 'clientWidth', { value: 1200, configurable: true });
});
afterEach(() => {
  stop?.();
  Object.assign(Element.prototype, { getBoundingClientRect: original.rect, getClientRects: original.rects });
});

const FIELD = '<input type="email" id="field" data-box="100 100 300 30">';
/** Puts a page together, gives the field focus, and then opens what stands after it. */
function open(page: string, later = '') {
  document.body.innerHTML = page;
  stop = trackFocus(document);
  const field = document.getElementById('field')!;
  field.focus();
  document.body.insertAdjacentHTML('beforeend', later);
  return privateSuggestionLists(field);
}
const $ = <T extends Element = Element>(selector: string) => document.querySelector<T>(selector)!;

describe('lists that open for a private field', () => {
  it.each([
    ['jQuery UI', '<ul class="ui-autocomplete" style="position: absolute" data-box="100 132 300 200"><li data-box="100 132 300 30">anna@example.org</li></ul>'],
    ['a menu above the field', '<div role="menu" style="position: fixed" data-box="100 20 300 72"><button data-box="100 40 300 30">anna@example.org</button></div>'],
    ['a popover', '<div popover data-box="90 138 320 200"><p data-box="100 142 300 30">anna@example.org</p></div>'],
    ['a list further from the field', '<ul style="position: absolute" data-box="100 156 300 200"><li data-box="100 156 300 30">anna@example.org</li></ul>'],
  ])('covers %s, though nothing links it', (_name, list) => {
    const lists = open(FIELD, list);
    expect(lists).toEqual([document.body.lastElementChild]);
    expect(isPrivateSuggestion(document.body.lastElementChild!.firstElementChild!)).toBe(true);
  });

  it('covers a listbox in a component of its own', () => {
    open(FIELD, '<x-list data-box="100 130 300 200" style="position: absolute"></x-list>');
    $('x-list').attachShadow({ mode: 'open' }).innerHTML = '<div role="listbox" data-box="100 130 300 200"><div role="option" data-box="100 130 300 30">anna@example.org</div></div>';
    expect(privateSuggestionLists($('#field'))).toEqual([$('x-list')]);
    expect(isPrivateSuggestion($('x-list').shadowRoot!.querySelector('[role=option]')!)).toBe(true);
  });

  it('keeps a list private until it is gone, also when the click comes after that', () => {
    open(FIELD + '<button id="next">Next</button>', '<ul style="position: absolute" data-box="100 132 300 200"><li data-box="100 132 300 30">anna@example.org</li></ul>');
    const option = $('li');
    option.dispatchEvent(new Event('pointerdown', { bubbles: true, composed: true }));
    $<HTMLElement>('#next').focus();
    expect(privateSuggestionLists($('#field'))).toEqual([$('ul')]);
    $('ul').removeAttribute('data-box');
    privateSuggestionLists($('#field'));
    expect(privateSuggestionLists($('#field'))).toEqual([]);
    expect(isPrivateSuggestion(option)).toBe(true);
    $('#next').dispatchEvent(new Event('pointerdown', { bubbles: true, composed: true }));
    expect(isPrivateSuggestion(option)).toBe(false);
  });

  it('knows a list that opens while the field is being pressed, before it has focus', () => {
    document.body.innerHTML = FIELD;
    stop = trackFocus(document);
    $('#field').dispatchEvent(new Event('pointerdown', { bubbles: true, composed: true }));
    document.body.insertAdjacentHTML('beforeend', '<ul style="position: absolute" data-box="100 132 300 200"><li data-box="100 132 300 30">anna@example.org</li></ul>');
    $<HTMLElement>('#field').focus();
    expect(privateSuggestionLists($('#field'))).toEqual([$('ul')]);
  });
});

describe('what only stands near a private field', () => {
  it('leaves a list alone that was on the page before, such as the messages of a mail program', () => {
    const messages = '<div role="listbox" data-box="0 200 500 580"><div role="option" data-box="0 200 500 60">Lunch?</div></div>';
    expect(open(FIELD + messages)).toEqual([]);
    expect(isPrivateSuggestion($('[role=option]'))).toBe(false);
  });

  it('still covers a listbox right under the field that was there before', () => {
    expect(open(FIELD + '<div role="listbox" data-box="100 135 300 200"></div>')).toEqual([$('[role=listbox]')]);
  });

  it.each([
    ['a label that floats in the next field', '<div data-box="100 138 300 40"><span style="position: absolute" data-box="110 140 280 20">Your secret word</span></div>', ''],
    ['the box that holds the next field', '', '<div style="position: absolute" data-box="100 138 300 40"><input data-box="100 138 300 40"></div>'],
    ['a bar across the page', '', '<header style="position: fixed" data-box="0 40 1200 50"></header>'],
    ['a list beside something else', '', '<ul style="position: absolute" data-box="600 132 300 200"><li data-box="600 132 300 30">Settings</li></ul>'],
    ['what scrolls under the field', '', '<div data-box="100 138 300 40">Read our terms</div>'],
  ])('does not cover %s', (_name, before, later) => {
    expect(open(FIELD + before, later)).toEqual([]);
  });

  it('does not cover the rules for a new password', () => {
    expect(open('<input type="password" id="field" data-box="100 100 300 30">',
      '<div style="position: absolute" data-box="100 132 300 90">At least 8 characters</div>')).toEqual([]);
  });

  it('does not take a table for a list, though the box that filters it points at it', () => {
    expect(open('<input type="search" placeholder="Name or email" id="field" aria-controls="people" data-box="800 50 180 30"><table id="people" data-box="0 100 1000 600"><tr><td>Ann</td></tr></table>')).toEqual([]);
    expect(isPrivateSuggestion($('td'))).toBe(false);
  });

  it('leaves the lists of ordinary fields alone', () => {
    expect(open('<input id="field" name="city" data-box="100 100 300 30">',
      '<ul style="position: absolute" data-box="100 132 300 200"><li data-box="100 132 300 30">Paris</li></ul>')).toEqual([]);
  });
});
