import ts from 'typescript';
import { describe, it, expect } from 'vitest';

import { REDACTED } from '@/lib/capture/redaction';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import type {
  ElementDescriptor,
  EventPayloadMap,
  EventType,
  SessionEvent,
} from '@/lib/session/types';
import { buildBundle } from './bundle';
import { buildPlaywrightRepro, locatorFor } from './playwright';

/** An event at `t` ms on the fixture's primary tab, for types the builder has no helper for. */
function event<T extends EventType>(
  type: T,
  payload: EventPayloadMap[T],
  t: number,
  tabId = 1,
): SessionEvent {
  return {
    id: `x_${type}_${t}`,
    sessionId: 'sess_fixture',
    t,
    tabId,
    type,
    importance: 1,
    payload,
  } as SessionEvent;
}

function click(descriptor: ElementDescriptor, t: number, tabId = 1): SessionEvent {
  return event('click', { descriptor, modifiers: [] }, t, tabId);
}

function input(
  descriptor: ElementDescriptor,
  value: string,
  t: number,
  opts: { redacted?: boolean; inputType?: string } = {},
): SessionEvent {
  return event(
    'input',
    {
      descriptor,
      value,
      redacted: opts.redacted ?? false,
      inputType: opts.inputType ?? 'text',
    },
    t,
  );
}

function script(events: SessionEvent[], level?: 'L0' | 'L1' | 'L2' | 'L3'): string {
  const { session } = new SessionBuilder().build();
  const out = buildPlaywrightRepro(session, events, level);
  expect(out).not.toBeNull();
  return out!;
}

/** Statements of the test body, without comments or blank lines. */
function statements(src: string): string[] {
  const body = src.slice(src.indexOf('async ({ page }) => {'));
  return body
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('//') && l !== '});');
}

/** Syntax errors of the generated TypeScript. */
function syntaxErrors(src: string): string[] {
  const out = ts.transpileModule(src, {
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return (out.diagnostics ?? []).map((d) =>
    ts.flattenDiagnosticMessageText(d.messageText, '\n'),
  );
}

describe('buildPlaywrightRepro', () => {
  it('returns null when nothing can be replayed', () => {
    const { session, events } = new SessionBuilder()
      .consoleLog('error', 'boom')
      .note('just a note')
      .build();
    expect(buildPlaywrightRepro(session, events)).toBeNull();
  });

  it('replays a recorded flow in order, with the reporter context as comments', () => {
    const { session, events } = new SessionBuilder()
      .input('email', 'ada@example.com')
      .click('Apply')
      .nav('https://app.example.com/checkout?step=2')
      .note('Total did not change')
      .marker('BUG HERE')
      .build();
    const src = buildPlaywrightRepro(session, events)!;

    expect(statements(src)).toEqual([
      'await page.goto(url("/dashboard"));',
      'await page.locator("input[name=\\"email\\"]").fill("ada@example.com");',
      'await page.getByRole("button", { name: "Apply", exact: true }).click();',
      'await expect(page).toHaveURL(at("/checkout?step=2"));',
    ]);
    expect(src).toMatch(/\/\/ \[\d\d:\d\d\] Note: Total did not change\n/);
    expect(src).toMatch(/\/\/ \[\d\d:\d\d\] Marker: BUG HERE\n/);
    expect(src.indexOf('Note: Total')).toBeGreaterThan(src.indexOf('toHaveURL'));
    expect(src).toContain('const RECORDED_ORIGIN = "https://app.example.com";');
    expect(src).toContain("import { test, expect } from '@playwright/test';");
    expect(src).toContain('test("Fixture session", async ({ page }) => {');
    expect(syntaxErrors(src)).toEqual([]);
  });

  it('is deterministic', () => {
    const build = () => {
      const { session, events } = new SessionBuilder()
        .click('Save')
        .input('q', 'x')
        .build();
      return buildPlaywrightRepro(session, events);
    };
    expect(build()).toBe(build());
  });

  it('reads a redacted value from a named environment variable', () => {
    const { session, events } = new SessionBuilder()
      .input('password', REDACTED, { redacted: true, inputType: 'password' })
      .click('Sign in')
      .build();
    const src = buildPlaywrightRepro(session, events)!;

    expect(src).not.toContain(REDACTED);
    expect(statements(src)[1]).toBe(
      'await page.locator("input[name=\\"password\\"]").fill(secret("REPRO_PASSWORD", "input \\"password\\""));',
    );
    expect(src).toContain('//   REPRO_PASSWORD: input "password"');
    expect(src).toContain('function secret(name: string, field: string): string {');
    expect(src).toContain('throw new Error(');
    expect(syntaxErrors(src)).toEqual([]);
  });

  it('gives each redacted field its own variable and reuses it for the same field', () => {
    const pin = { tag: 'input', ariaLabel: 'PIN', selector: '#pin' };
    const otherPin = { tag: 'input', ariaLabel: 'PIN', selector: '#pin2' };
    const src = script([
      input(pin, REDACTED, 1, { redacted: true }),
      click({ tag: 'button', text: 'Next' }, 2),
      input(pin, REDACTED, 3, { redacted: true }),
      input(otherPin, `x${REDACTED}`, 4),
    ]);
    expect(src.match(/secret\("REPRO_PIN",/g)).toHaveLength(2);
    expect(src).toContain('secret("REPRO_PIN_2",');
    // The shared "PIN" name would match both fields, so the selectors are used.
    expect(src).toContain('page.locator("#pin").fill(secret("REPRO_PIN",');
    expect(src).toContain('page.locator("#pin2").fill(secret("REPRO_PIN_2",');
    expect(src).not.toContain('name: "PIN"');
  });

  it('omits the secret helper when nothing was redacted', () => {
    expect(script([click({ tag: 'button', text: 'Go' }, 1)])).not.toContain(
      'function secret',
    );
  });

  it('keeps only the last value of a field typed in several bursts', () => {
    const field = { tag: 'input', selector: '#q' };
    const src = script([
      input(field, 'he', 1),
      input(field, 'hello', 2),
      input(field, 'hello world', 3),
    ]);
    expect(statements(src).filter((s) => s.includes('.fill('))).toEqual([
      'await page.locator("#q").fill("hello world");',
    ]);
  });

  it('chooses the most readable locator the descriptor supports', () => {
    expect(
      locatorFor({ tag: 'div', selector: '[data-testid="cart-total"]', text: '$1' }),
    ).toBe('page.getByTestId("cart-total")');
    expect(locatorFor({ tag: 'a', text: 'Back to bag', selector: 'main > a' })).toBe(
      'page.getByRole("link", { name: "Back to bag", exact: true })',
    );
    expect(
      locatorFor({ tag: 'div', role: 'tab', text: 'Billing', selector: '#t2' }),
    ).toBe('page.getByRole("tab", { name: "Billing", exact: true })');
    expect(
      locatorFor(
        { tag: 'input', ariaLabel: 'Discount code', selector: '#promo' },
        'text',
      ),
    ).toBe('page.getByRole("textbox", { name: "Discount code", exact: true })');
    expect(
      locatorFor({ tag: 'input', ariaLabel: 'Colour', selector: '#c' }, 'color'),
    ).toBe('page.getByLabel("Colour", { exact: true })');
    // A text field's text is its value, so it falls through to the selector.
    expect(
      locatorFor({ tag: 'input', text: 'Alex', selector: 'label > input' }, 'text'),
    ).toBe('page.locator("label > input")');
    expect(locatorFor({ tag: 'input', name: 'q"x' })).toBe(
      'page.locator("input[name=\\"q\\\\\\"x\\"]")',
    );
    expect(locatorFor({ tag: 'span', text: 'Total' })).toBe(
      'page.getByText("Total", { exact: true })',
    );
    expect(locatorFor({ tag: 'div' })).toBeNull();
  });

  it('matches a name cut at the 80-character capture cap as a prefix', () => {
    const long = 'x'.repeat(80);
    expect(locatorFor({ tag: 'button', text: long })).toBe(
      `page.getByRole("button", { name: "${long}" })`,
    );
    expect(locatorFor({ tag: 'p', text: long })).toBe(`page.getByText("${long}")`);
  });

  it('replays selects, keys, chords and modified clicks', () => {
    const src = script([
      input({ tag: 'select', name: 'size', selector: '#size' }, 'L', 1, {
        inputType: 'select',
      }),
      click({ tag: 'select', selector: '#size' }, 2),
      event(
        'key',
        { key: 'Enter', modifiers: [], descriptor: { tag: 'input', selector: '#q' } },
        3,
      ),
      event(
        'key',
        { key: 'Ctrl+K', modifiers: ['ctrl'], descriptor: { tag: 'body' } },
        4,
      ),
      event(
        'click',
        {
          descriptor: { tag: 'a', text: 'Docs' },
          modifiers: ['meta', 'shift'],
          button: 1,
        },
        5,
      ),
      event(
        'click',
        { descriptor: { tag: 'span', selector: '#menu' }, modifiers: [], button: 2 },
        6,
      ),
    ]);
    expect(statements(src).slice(1)).toEqual([
      'await page.locator("#size").selectOption("L");',
      'await page.locator("#q").press("Enter");',
      'await page.keyboard.press("Control+K");',
      'await page.getByRole("link", { name: "Docs", exact: true }).click({ modifiers: ["Meta", "Shift"], button: "middle" });',
      'await page.locator("#menu").click({ button: "right" });',
    ]);
  });

  it('lets the click replay checkboxes and leaves file choices as a TODO', () => {
    const src = script([
      click({ tag: 'input', selector: '#terms' }, 1),
      input({ tag: 'input', selector: '#terms' }, 'on', 2, { inputType: 'checkbox' }),
      input({ tag: 'input', selector: '#upload' }, 'C:\\fakepath\\a.csv', 3, {
        inputType: 'file',
      }),
    ]);
    expect(statements(src).slice(1)).toEqual(['await page.locator("#terms").click();']);
    expect(src).toContain(
      'TODO: the reporter chose a file for input "#upload"; attach one with setInputFiles.',
    );
    expect(src).not.toContain('fakepath');
  });

  it('leaves a step it cannot locate as a TODO and counts it in the header', () => {
    const src = script([
      click({ tag: 'div' }, 1),
      click({ tag: 'button', text: 'Ok' }, 2),
    ]);
    expect(src).toContain(
      '// [00:00] TODO: click div "div"; the recording kept no way to find it.',
    );
    expect(src).toContain(
      '// 1 step(s) could not be located and are left as TODO comments.',
    );
  });

  it('opens typed addresses, reloads, follows in-app routes and drops repeated URL checks', () => {
    const src = script([
      event(
        'nav',
        { url: 'https://app.example.com/dashboard', transitionType: 'reload' },
        0,
      ),
      click({ tag: 'a', text: 'Orders' }, 1),
      event(
        'nav',
        { url: 'https://app.example.com/orders', transitionType: 'link' },
        2,
      ),
      event(
        'spa-route',
        { url: 'https://app.example.com/orders', method: 'replaceState' },
        3,
      ),
      event(
        'spa-route',
        { url: 'https://app.example.com/orders/7#notes', method: 'pushState' },
        4,
      ),
      event(
        'nav',
        { url: 'https://app.example.com/dashboard', transitionType: 'reload' },
        5,
      ),
      event('nav', { url: 'https://status.example.org/', transitionType: 'typed' }, 6),
    ]);
    expect(statements(src)).toEqual([
      'await page.goto(url("/dashboard"));',
      'await page.getByRole("link", { name: "Orders", exact: true }).click();',
      'await expect(page).toHaveURL(at("/orders"));',
      'await expect(page).toHaveURL(at("/orders/7#notes"));',
      'await page.reload();',
      'await page.goto(url("https://status.example.org/"));',
    ]);
  });

  it('opens a start page whose query was redacted without the query', () => {
    const { session, events } = new SessionBuilder({
      initialUrl: `https://app.example.com/reset?token=${encodeURIComponent(REDACTED)}`,
    })
      .click('Reset')
      .build();
    expect(statements(buildPlaywrightRepro(session, events)!)[0]).toBe(
      'await page.goto(url("/reset"));',
    );
  });

  it('replays only the primary tab and says how much it skipped', () => {
    const src = script([
      click({ tag: 'button', text: 'Open report' }, 1),
      event('tab-opened', { url: 'https://app.example.com/report/7' }, 2, 2),
      click({ tag: 'button', text: 'Print' }, 3, 2),
      click({ tag: 'button', text: 'Close' }, 4),
    ]);
    expect(statements(src).join('\n')).not.toContain('Print');
    expect(src).toContain('// 1 step(s) in other tabs are not replayed.');
    expect(src).toContain(
      'The page opened another tab at https://app.example.com/report/7. Steps there are not replayed.',
    );
  });

  it('turns annotations, narration and page errors into comments', () => {
    const { session, events } = new SessionBuilder()
      .click('Apply')
      .annotation([
        {
          tool: 'rect',
          color: '#f00',
          strokeWidth: 2,
          text: 'Total is still $120',
          targetDescriptor: { tag: 'div', id: 'total', selector: '#total' },
        },
      ])
      .annotation([{ tool: 'pen', color: '#f00', strokeWidth: 2, points: [] }])
      .voice('the discount never shows up', 1000, 2000)
      .error('TypeError: total is undefined')
      .build();
    const src = buildPlaywrightRepro(session, events)!;
    expect(src).toContain(
      'The reporter annotated on div "total": "Total is still $120"',
    );
    expect(src).toContain('The reporter marked up a screenshot here.');
    expect(src).toContain('The reporter said: "the discount never shows up"');
    expect(src).toMatch(/Page error \(\w+\): TypeError: total is undefined/);
  });

  it('keeps recorded text from escaping its comment or string', () => {
    const tricky = 'a"b\\c\n}); await page.close(); //\u2028x';
    const src = script([
      input({ tag: 'input', selector: '#t' }, tricky, 1),
      event('note', { text: `line one\nawait page.close();\r\n*/` }, 2),
    ]);
    expect(statements(src)).toHaveLength(2);
    expect(src).toContain('// [00:00] Note: line one await page.close(); */');
    expect(syntaxErrors(src)).toEqual([]);
  });

  it('notes the Minimal level, whose events keep element text only', () => {
    const src = script([click({ tag: 'button', text: 'Pay' }, 1)], 'L3');
    expect(src).toContain('exported at the Minimal level');
    expect(src).toContain('Export at Full or Standard for exact locators.');
  });
});

describe('repro.spec.ts in the bundle', () => {
  it('is included when the recording has steps to replay', async () => {
    const { session, events, assets } = new SessionBuilder().click('Save').build();
    for (const level of ['L0', 'L1', 'L2', 'L3'] as const) {
      const files = await buildBundle({ session, events, assets, level });
      const repro = files.find((f) => f.path === 'repro.spec.ts');
      expect(repro?.text, level).toContain(
        'getByRole("button", { name: "Save", exact: true })',
      );
    }
  });

  it('is absent when there is nothing to replay', async () => {
    const { session, events, assets } = new SessionBuilder()
      .consoleLog('log', 'hi')
      .build();
    const files = await buildBundle({ session, events, assets, level: 'L0' });
    expect(files.some((f) => f.path === 'repro.spec.ts')).toBe(false);
  });
});
