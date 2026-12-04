import { describe, expect, it } from 'vitest';

import { SessionBuilder } from '@/lib/fixtures/session-builder';
import type {
  ElementDescriptor,
  EventPayloadMap,
  EventType,
  Session,
  SessionEvent,
} from '@/lib/session/types';
import {
  buildPlaywrightTest,
  escapeCssAttrValue,
  escapeCssIdent,
} from './playwright';

let seq = 0;
function evt<T extends EventType>(
  type: T,
  payload: EventPayloadMap[T],
  t = (seq + 1) * 500,
  tabId = 1,
): SessionEvent {
  return {
    id: `evt_${++seq}`,
    sessionId: 'sess_fixture',
    t,
    tabId,
    type,
    importance: 2,
    payload,
  } as SessionEvent;
}

function makeSession(name: string, initialUrl: string): Session {
  return new SessionBuilder({ name, initialUrl }).build().session;
}

describe('buildPlaywrightTest', () => {
  it('generates a valid single-tab test with accessible locators and markers', () => {
    const session = makeSession('Checkout bug', 'http://localhost:5319/checkout.html');
    const events: SessionEvent[] = [
      evt('click', {
        descriptor: { tag: 'button', role: 'button', ariaLabel: 'Apply', text: 'Apply' },
        modifiers: [],
      }),
      evt('input', {
        descriptor: { tag: 'input', id: 'discount', ariaLabel: 'Discount code' },
        value: 'SAVE20',
        redacted: false,
        inputType: 'text',
      }),
      evt('marker', { name: 'Discount not applied' }),
    ];

    const result = buildPlaywrightTest(session, events);

    expect(result.code).toContain("import { test, expect } from '@playwright/test';");
    expect(result.code).toContain('async ({ page }) => {');
    expect(result.code).not.toContain('context');
    expect(result.code).toContain('await page.goto("http://localhost:5319/checkout.html");');
    expect(result.code).toContain(
      'await page.getByRole("button", { name: "Apply", exact: true }).click();',
    );
    expect(result.code).toContain('await page.getByLabel("Discount code").fill("SAVE20");');
    expect(result.code).toContain('// [00:');
    expect(result.code).toContain('MARKER: Discount not applied');
    expect(result.hasRedactedInputs).toBe(false);
    expect(result.warnings).toHaveLength(0);
  });

  it('follows locator priority and warns on text-only, CSS fallback, and missing descriptors', () => {
    const session = makeSession('Locators', 'https://example.com');
    const clickDesc = (descriptor: ElementDescriptor) =>
      evt('click', { descriptor, modifiers: [] });

    const events: SessionEvent[] = [
      clickDesc({ tag: 'div', selector: '[data-testid="submit-btn"]' }),
      clickDesc({ tag: 'a', text: 'Learn more' }),
      clickDesc({ tag: 'span', text: 'Tap me' }),
      clickDesc({ tag: 'div', selector: 'div.card > span:nth-of-type(2)' }),
      clickDesc({ tag: 'div' }),
    ];

    const result = buildPlaywrightTest(session, events);
    expect(result.code).toContain('page.locator("[data-testid=\\"submit-btn\\"]").click()');
    expect(result.code).toContain(
      'page.getByRole("link", { name: "Learn more", exact: true }).click()',
    );
    expect(result.code).toContain('page.locator("div.card > span:nth-of-type(2)").click()');
    expect(result.code).toContain('// Warning: CSS fallback selector');
    expect(result.code).toContain('// TODO: click on <div> could not be localized');
    expect(result.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it('escapes special CSS characters in IDs and form-control names', () => {
    expect(escapeCssIdent(':r0:')).toBe('\\:r0\\:');
    expect(escapeCssIdent('user.email')).toBe('user\\.email');
    expect(escapeCssIdent('items[0]')).toBe('items\\[0\\]');
    expect(escapeCssAttrValue('a"b\\c')).toBe('a\\"b\\\\c');

    const session = makeSession('CSS escaping', 'https://example.com');
    const events: SessionEvent[] = [
      evt('input', {
        descriptor: { tag: 'input', id: ':r0:' },
        value: 'hello',
        redacted: false,
      }),
      evt('input', {
        descriptor: { tag: 'input', name: 'items[0]."code"' },
        value: 'world',
        redacted: false,
      }),
    ];

    const result = buildPlaywrightTest(session, events);
    expect(result.code).toContain('page.locator("#\\\\:r0\\\\:").fill("hello")');
    expect(result.code).toContain(
      'page.locator("input[name=\\"items[0].\\\\\\"code\\\\\\"\\"]").fill("world")',
    );
  });

  it('safely escapes JS injection payloads and comment-closing sequences', () => {
    const session = makeSession('x"); process.exit(1); //', 'https://example.com');
    const events: SessionEvent[] = [
      evt('input', {
        descriptor: { tag: 'textarea', id: 'bio' },
        value: '`; alert(`${1}`); //',
        redacted: false,
      }),
      evt('marker', { name: 'break */ process.exit(1)\nnewline' }),
    ];

    const result = buildPlaywrightTest(session, events);
    expect(result.code).toContain('test("x\\"); process.exit(1); //"');
    expect(result.code).toContain('.fill("`; alert(`${1}`); //")');
    expect(result.code).toContain('MARKER: break * / process.exit(1) newline');
    expect(result.code).not.toContain('*/ process.exit');
  });

  it('never emits redacted secrets into executable code', () => {
    const session = makeSession('Redacted', 'https://example.com/login');
    const events: SessionEvent[] = [
      evt('input', {
        descriptor: { tag: 'input', id: 'password', name: 'password' },
        value: '«redacted»',
        redacted: true,
        inputType: 'password',
      }),
    ];

    const result = buildPlaywrightTest(session, events);
    expect(result.hasRedactedInputs).toBe(true);
    expect(result.code).not.toContain('«redacted»');
    expect(result.code).toContain('// TODO: supply value for redacted field');
    expect(result.code).toContain(
      "// await page.locator(\"#password\").fill(process.env.TEST_PASSWORD ?? '');",
    );
  });

  it('handles selectOption, keyboard presses, and deduplicated nav/spa-route assertions', () => {
    const session = makeSession('Nav and keys', 'https://example.com/start');
    const events: SessionEvent[] = [
      evt('input', {
        descriptor: { tag: 'select', id: 'country' },
        value: 'US',
        redacted: false,
        inputType: 'select',
      }),
      evt('key', {
        key: 'Enter',
        modifiers: [],
        descriptor: { tag: 'input', id: 'search' },
      }),
      evt('nav', { url: 'https://example.com/start' }),
      evt('spa-route', { url: 'https://example.com/results', method: 'pushState' }),
    ];

    const result = buildPlaywrightTest(session, events);
    expect(result.code).toContain('await page.locator("#country").selectOption("US");');
    expect(result.code).toContain('await page.locator("#search").press("Enter");');
    expect(result.code).not.toContain('toHaveURL("https://example.com/start")');
    expect(result.code).toContain('await expect(page).toHaveURL("https://example.com/results");');
  });

  it('uses { page, context } and bounded waits for paired popups, and TODOs for unpaired popups', () => {
    const session = makeSession('Multi-tab', 'https://example.com');
    const events: SessionEvent[] = [
      evt(
        'click',
        {
          descriptor: { tag: 'a', role: 'link', text: 'Careers' },
          modifiers: [],
        },
        500,
        1,
      ),
      evt('tab-opened', { url: 'https://careers.example.org', openerTabId: 1 }, 1200, 2),
      evt(
        'click',
        {
          descriptor: { tag: 'button', role: 'button', text: 'Apply' },
          modifiers: [],
        },
        1800,
        2,
      ),
      evt('tab-opened', { url: 'https://auth.example.org', openerTabId: 1 }, 9000, 3),
      evt('tab-switch', { fromTabId: 2, toTabId: 1 }, 9200, 1),
      evt('tab-closed', {}, 9500, 2),
    ];

    const result = buildPlaywrightTest(session, events);
    expect(result.code).toContain('async ({ page, context }) => {');
    expect(result.code).toContain("context.waitForEvent('page', { timeout: 5000 })");
    expect(result.code).toContain(
      'await page2.getByRole("button", { name: "Apply", exact: true }).click();',
    );
    expect(result.code).toContain('// TODO: New tab (page3) opened at https://auth.example.org');
    expect(result.code).toContain('const page3 = await context.newPage();');
    expect(result.code).toContain('await page.bringToFront();');
    expect(result.code).toContain('await page2.close();');
  });

  it('handles empty sessions gracefully without throwing', () => {
    const emptySession = makeSession('', '');
    emptySession.tabs = [];
    const result = buildPlaywrightTest(emptySession, []);
    expect(result.code).toContain('test("Recorded session reproduction"');
    expect(result.code).toContain('// No user interactions were recorded in this session.');
    expect(result.warnings.length).toBeGreaterThanOrEqual(1);
  });

  it('re-emits identical input values after click, Enter, or navigation while still deduplicating consecutive repeats', () => {
    const session = makeSession('Repeat input', 'http://localhost:5319/checkout.html');
    const fieldDesc: ElementDescriptor = { tag: 'input', id: 'promo', ariaLabel: 'Discount code' };
    const events: SessionEvent[] = [
      evt('input', { descriptor: fieldDesc, value: 'SAVE20', redacted: false }),
      evt('input', { descriptor: fieldDesc, value: 'SAVE20', redacted: false }), // consecutive duplicate
      evt('click', {
        descriptor: { tag: 'button', role: 'button', text: 'Apply' },
        modifiers: [],
      }),
      evt('input', { descriptor: fieldDesc, value: 'SAVE20', redacted: false }), // after click: must emit
    ];

    const result = buildPlaywrightTest(session, events);
    const matches = result.code.match(/\.fill\("SAVE20"\)/g) ?? [];
    expect(matches).toHaveLength(2);
  });

  it('uses exact: true for non-truncated accessible names and omits it for >=80 char truncated text', () => {
    const session = makeSession('Exact matching', 'https://example.com');
    const longText = 'A'.repeat(80);
    const events: SessionEvent[] = [
      evt('click', {
        descriptor: { tag: 'button', role: 'button', text: 'Apply' },
        modifiers: [],
      }),
      evt('click', {
        descriptor: { tag: 'button', role: 'button', text: 'Apply discount' },
        modifiers: [],
      }),
      evt('click', {
        descriptor: { tag: 'summary', text: 'Details' },
        modifiers: [],
      }),
      evt('click', {
        descriptor: { tag: 'button', role: 'button', text: longText },
        modifiers: [],
      }),
    ];

    const result = buildPlaywrightTest(session, events);
    expect(result.code).toContain('page.getByRole("button", { name: "Apply", exact: true }).click()');
    expect(result.code).toContain(
      'page.getByRole("button", { name: "Apply discount", exact: true }).click()',
    );
    expect(result.code).toContain('page.getByText("Details", { exact: true }).click()');
    expect(result.code).toContain(`page.getByRole("button", { name: ${JSON.stringify(longText)} }).click()`);
  });

  it('clears stale tab mappings when a non-primary tab closes', () => {
    const session = makeSession('Closed tab cleanup', 'https://example.com');
    const events: SessionEvent[] = [
      evt('tab-opened', { url: 'https://example.com/pop', openerTabId: 1 }, 500, 2),
      evt('tab-closed', {}, 1000, 2),
      evt(
        'click',
        { descriptor: { tag: 'button', role: 'button', text: 'Late' }, modifiers: [] },
        1500,
        2,
      ),
    ];

    const result = buildPlaywrightTest(session, events);
    expect(result.code).toContain('await page2.close();');
    expect(result.code).toContain('// TODO: click occurred on unmapped tab 2 (Late)');
    expect(result.code).not.toContain('await page2.getByRole');
  });
});
