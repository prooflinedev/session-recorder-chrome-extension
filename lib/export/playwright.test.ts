import { describe, it, expect } from 'vitest';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import {
  buildPlaywrightScript,
  buildCypressScript,
  formatPlaywrightLocator,
  formatCypressSelector,
} from './playwright';
import type { ElementDescriptor } from '@/lib/session/types';

describe('formatPlaywrightLocator', () => {
  it('prefers [data-testid] if present in selector', () => {
    const desc: ElementDescriptor = {
      tag: 'button',
      selector: '[data-testid="submit-btn"]',
      text: 'Submit',
    };
    expect(formatPlaywrightLocator(desc)).toBe('page.getByTestId("submit-btn")');
  });

  it('uses ID selector when id is present', () => {
    const desc: ElementDescriptor = {
      tag: 'input',
      id: 'email-field',
      name: 'email',
    };
    expect(formatPlaywrightLocator(desc)).toBe('page.locator("#email-field")');
  });

  it('uses accessible role and name when role is standard and text is available', () => {
    const desc: ElementDescriptor = {
      tag: 'div',
      role: 'button',
      text: 'Confirm Purchase',
    };
    expect(formatPlaywrightLocator(desc)).toBe(
      'page.getByRole("button", { name: "Confirm Purchase" })',
    );
  });

  it('uses ariaLabel if available', () => {
    const desc: ElementDescriptor = {
      tag: 'svg',
      ariaLabel: 'Close dialog',
    };
    expect(formatPlaywrightLocator(desc)).toBe('page.getByLabel("Close dialog")');
  });

  it('uses name attribute for form inputs', () => {
    const desc: ElementDescriptor = {
      tag: 'input',
      name: 'username',
    };
    expect(formatPlaywrightLocator(desc)).toBe('page.locator("[name=\\"username\\"]")');
  });

  it('falls back to custom selector or visible text', () => {
    const desc: ElementDescriptor = {
      tag: 'div',
      selector: '.card > span.title',
    };
    expect(formatPlaywrightLocator(desc)).toBe('page.locator(".card > span.title")');

    const descText: ElementDescriptor = {
      tag: 'span',
      text: 'Item details',
    };
    expect(formatPlaywrightLocator(descText)).toBe('page.getByText("Item details")');
  });
});

describe('formatCypressSelector', () => {
  it('formats id and selector targets', () => {
    expect(formatCypressSelector({ tag: 'button', id: 'checkout' })).toEqual({
      method: 'get',
      arg: '#checkout',
    });
    expect(formatCypressSelector({ tag: 'div', selector: '.modal > .btn' })).toEqual({
      method: 'get',
      arg: '.modal > .btn',
    });
    expect(formatCypressSelector({ tag: 'span', text: 'Welcome' })).toEqual({
      method: 'contains',
      arg: 'Welcome',
    });
  });
});

describe('buildPlaywrightScript', () => {
  it('generates a complete reproducible Playwright test script', () => {
    const { session, events } = new SessionBuilder({ name: 'Checkout Crash Repro' })
      .nav('https://shop.example.com/cart', 'Cart')
      .click('Apply Promo')
      .input('coupon', 'DISCOUNT20')
      .scroll()
      .key('Enter')
      .net('POST', 'https://api.shop.example.com/coupon', {
        status: 500,
        reqBody: JSON.stringify({ code: 'DISCOUNT20' }),
      })
      .consoleLog('error', 'Uncaught SyntaxError in bundle.js:42')
      .error('Server returned 500 Internal Error')
      .marker('Checkout button clicked')
      .note('The application crashed after submitting coupon')
      .build();

    const script = buildPlaywrightScript(session, events, {
      harPath: 'network.har',
    });

    expect(script).toContain("import { test, expect } from '@playwright/test';");
    expect(script).toContain("test.describe(\"Checkout Crash Repro\", () => {");
    expect(script).toContain("page.routeFromHAR(\"network.har\"");
    expect(script).toContain("await page.goto(\"https://shop.example.com/cart\");");
    expect(script).toContain("await page.getByRole(\"button\", { name: \"Apply Promo\" }).click();");
    expect(script).toContain("await page.locator(\"[name=\\\"coupon\\\"]\").fill(\"DISCOUNT20\");");
    expect(script).toContain("await page.keyboard.press(\"Enter\");");
    expect(script).toContain("// Marker: \"Checkout button clicked\"");
    expect(script).toContain("// Note: \"The application crashed after submitting coupon\"");
    expect(script).toContain("expect(pageErrors.length + consoleErrors.length).toBeGreaterThan(0);");
  });

  it('handles clicks with modifier keys and right-click', () => {
    const { session, events } = new SessionBuilder()
      .click('Open in background', { modifiers: ['Meta'], button: 0 })
      .click('Context menu', { button: 2 })
      .build();

    const script = buildPlaywrightScript(session, events, { useHar: false });
    expect(script).toContain('modifiers: ["Meta"]');
    expect(script).toContain("button: 'right'");
  });

  it('handles checkbox inputs and redacted values', () => {
    const { session, events } = new SessionBuilder()
      .input('agree', 'true', { inputType: 'checkbox' })
      .input('password', 'secret123', { redacted: true })
      .build();

    const script = buildPlaywrightScript(session, events, { useHar: false });
    expect(script).toContain('.check();');
    expect(script).toContain("fill('«redacted»')");
  });

  it('asserts URL when no errors occurred during recording', () => {
    const { session, events } = new SessionBuilder()
      .click('Next')
      .build();

    const script = buildPlaywrightScript(session, events, { useHar: false });
    expect(script).toContain("await expect(page).toHaveURL(");
  });

  it('omits routeFromHAR when useHar is false even with network events', () => {
    const { session, events } = new SessionBuilder()
      .nav('https://example.com')
      .net('GET', 'https://api.example.com/items', { status: 200 })
      .build();

    const script = buildPlaywrightScript(session, events, { useHar: false });
    expect(script).not.toContain('routeFromHAR');
    expect(script).toContain('await page.goto("https://example.com");');
  });

  it('preserves chronological execution order across interactions', () => {
    const { session, events } = new SessionBuilder()
      .nav('https://example.com/login')
      .input('username', 'alice')
      .input('password', 'secret123')
      .click('Log In')
      .build();

    const script = buildPlaywrightScript(session, events, { useHar: false });
    const gotoIdx = script.indexOf('page.goto("https://example.com/login")');
    const userIdx = script.indexOf('.fill("alice")');
    const passIdx = script.indexOf('.fill("secret123")');
    const clickIdx = script.indexOf('.click()');

    expect(gotoIdx).toBeGreaterThan(-1);
    expect(userIdx).toBeGreaterThan(gotoIdx);
    expect(passIdx).toBeGreaterThan(userIdx);
    expect(clickIdx).toBeGreaterThan(passIdx);
  });

  it('sanitizes line terminators in comments to prevent syntax injection', () => {
    const { session, events } = new SessionBuilder()
      .marker('Line 1\r\nLine 2\nLine 3')
      .note('First line\r\nSecond line')
      .build();

    const script = buildPlaywrightScript(session, events, { useHar: false });
    expect(script).toContain('// Marker: "Line 1 Line 2 Line 3"');
    expect(script).toContain('// Note: "First line Second line"');
    // Ensure no raw line breaks inside comment quotes
    expect(script).not.toMatch(/\/\/ Marker: "[^"]*[\r\n]/);
    expect(script).not.toMatch(/\/\/ Note: "[^"]*[\r\n]/);
  });

  it('deduplicates chord modifiers when key already includes modifier token', () => {
    const { session, events } = new SessionBuilder()
      .key('Ctrl+K', ['Control'])
      .key('s', ['Meta'])
      .build();

    const script = buildPlaywrightScript(session, events, { useHar: false });
    // Should NOT produce Control+Ctrl+K
    expect(script).not.toContain('Control+Ctrl+K');
    expect(script).toContain('press("Ctrl+K")');
    expect(script).toContain('press("Meta+s")');
  });
});

describe('buildCypressScript', () => {
  it('generates a Cypress reproduction test script', () => {
    const { session, events } = new SessionBuilder({ name: 'Form Validation Bug' })
      .click('Submit')
      .input('email', 'test@example.com')
      .note('Validation did not trigger')
      .build();

    const script = buildCypressScript(session, events);
    expect(script).toContain("describe(\"Form Validation Bug\", () => {");
    expect(script).toContain('cy.get("button.submit").click();');
    expect(script).toContain('cy.get("input[name=\\"email\\"]").clear().type("test@example.com");');
    expect(script).toContain('// Note: "Validation did not trigger"');
  });
});
