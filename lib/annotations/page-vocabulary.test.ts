// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pageVocabularyContext } from './page-vocabulary';

beforeEach(() => {
  // jsdom has no layout: everything is on screen.
  const box = { top: 0, left: 0, bottom: 20, right: 100, width: 100, height: 20 } as DOMRect;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(box);
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([box] as unknown as DOMRectList);
});
afterEach(() => vi.restoreAllMocks());

it('leaves out headings and labels in a part marked as private', () => {
  document.body.innerHTML =
    '<h1 data-sr-redact>Jane Doe</h1><h2>Invoices</h2>' +
    '<section data-sr-redact><label>Patient 4711 Miller</label></section>' +
    '<h3>Visits of <span data-sr-redact>Jane Doe</span></h3>';
  expect(pageVocabularyContext()).toBe('Invoices\nVisits of');
});
