import { describe, it, expect } from 'vitest';

import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { makeDefaultSettings } from '@/lib/session/settings';
import type { ClickPayload, SessionEvent } from '@/lib/session/types';
import { applyLevel } from './trimmer';
import { buildHar } from './har';
import { buildPlaywrightRepro } from './playwright-repro';

/** Mirrors how bundle.ts decides whether `network.har` lands in the zip. */
function hasHar(session: Parameters<typeof buildHar>[0], events: SessionEvent[]): boolean {
  return buildHar(session, events) !== null;
}

describe('buildPlaywrightRepro', () => {
  it('returns null when there is nothing to replay', () => {
    const { session, events } = new SessionBuilder()
      .consoleLog('log', 'hello')
      .net('GET', 'https://api.example.com/health')
      .build();
    expect(buildPlaywrightRepro(session, events, hasHar(session, events))).toBeNull();
  });

  it('replays clicks and fills against the initial URL', () => {
    const { session, events } = new SessionBuilder()
      .click('Import')
      .input('file-name', 'contacts.csv')
      .build();
    const repro = buildPlaywrightRepro(session, events, hasHar(session, events))!;

    expect(repro.path).toBe('repro.spec.ts');
    expect(repro.text).toContain(`await page.goto(${JSON.stringify(session.initialUrl)});`);
    expect(repro.text).toContain(`page.locator("button.import")`);
    expect(repro.text).toContain('.click();');
    expect(repro.text).toContain(`page.locator(${JSON.stringify('input[name="file-name"]')})`);
    expect(repro.text).toContain(`.fill("contacts.csv");`);
  });

  it('never writes a redacted value, and flags it as a TODO instead', () => {
    const { session, events } = new SessionBuilder()
      .input('password', 'hunter2', { redacted: true })
      .build();
    const repro = buildPlaywrightRepro(session, events, hasHar(session, events))!;

    expect(repro.text).not.toContain('hunter2');
    expect(repro.text).toContain('TODO');
    expect(repro.text).toContain('fill the redacted value');
  });

  it('scripts a checkbox toggle with setChecked, not fill', () => {
    const builder = new SessionBuilder();
    const { session, events } = builder
      .input('remember', 'on', { inputType: 'checkbox' })
      .build();
    // SessionBuilder's `input()` helper does not set `checked`; set it directly
    // the way the real content script does.
    const withChecked: SessionEvent[] = events.map((e) =>
      e.type === 'input' ? { ...e, payload: { ...e.payload, checked: true } } : e,
    );
    const repro = buildPlaywrightRepro(session, withChecked, hasHar(session, withChecked))!;

    expect(repro.text).toContain('.setChecked(true);');
    expect(repro.text).not.toContain('.fill(');
  });

  it('scripts a <select> with selectOption, not fill', () => {
    const { session, events } = new SessionBuilder()
      .input('country', 'de', { inputType: 'select' })
      .build();
    const repro = buildPlaywrightRepro(session, events, hasHar(session, events))!;

    expect(repro.text).toContain('.selectOption("de");');
    expect(repro.text).not.toContain('.fill(');
  });

  it('flags a file input as a TODO instead of fill()ing a fake browser path', () => {
    const { session, events } = new SessionBuilder()
      .input('attachment', 'C:\\fakepath\\contacts.csv', { inputType: 'file' })
      .build();
    const repro = buildPlaywrightRepro(session, events, hasHar(session, events))!;

    expect(repro.text).not.toContain('fakepath');
    expect(repro.text).not.toContain('.fill(');
    expect(repro.text).toContain('TODO');
    expect(repro.text).toContain('setInputFiles()');
  });

  it('adds routeFromHAR only when network.har actually lands in the export', () => {
    const withNet = new SessionBuilder().click('Go').net('GET', 'https://api.example.com/x').build();
    const withoutNet = new SessionBuilder().click('Go').build();

    expect(
      buildPlaywrightRepro(withNet.session, withNet.events, hasHar(withNet.session, withNet.events))!
        .text,
    ).toContain("page.routeFromHAR('network.har'");
    expect(
      buildPlaywrightRepro(
        withoutNet.session,
        withoutNet.events,
        hasHar(withoutNet.session, withoutNet.events),
      )!.text,
    ).not.toContain('routeFromHAR');
  });

  it('does not route through network.har when the export level trims every request away', () => {
    const { session, events } = new SessionBuilder()
      .click('Go')
      // A static image request: dropped entirely by dropStaticAssets at L1+,
      // so the L1 bundle's network.har would be null even though the raw
      // (untrimmed) capture this function also receives still has the request.
      .net('GET', 'https://cdn.example.com/logo.png', { mime: 'image/png' })
      .build();
    const trimmed = applyLevel(events, 'L1', {
      assetsById: new Map(),
      settings: makeDefaultSettings(),
    });
    expect(buildHar(session, trimmed)).toBeNull();

    // bundle.ts always passes the UNTRIMMED events for selectors, but the
    // level-aware `hasHar` flag for whether to route through network.har.
    const repro = buildPlaywrightRepro(session, events, hasHar(session, trimmed))!;
    expect(repro.text).not.toContain('routeFromHAR');
  });

  it('deduplicates a navigation that matches the already-current URL', () => {
    const { session, events } = new SessionBuilder()
      .nav(new SessionBuilder().build().session.initialUrl)
      .click('Go')
      .build();
    const repro = buildPlaywrightRepro(session, events, hasHar(session, events))!;
    // Only the leading page.goto; the redundant nav to the same URL is skipped.
    expect(repro.text.match(/page\.goto\(/g)).toHaveLength(1);
  });

  it('navigates again when the recording moves to a different URL', () => {
    const { session, events } = new SessionBuilder()
      .nav('https://app.example.com/contacts', 'Contacts')
      .click('Import')
      .build();
    const repro = buildPlaywrightRepro(session, events, hasHar(session, events))!;
    expect(repro.text).toContain(`await page.goto("https://app.example.com/contacts");`);
    expect(repro.text.match(/page\.goto\(/g)).toHaveLength(2);
  });

  it('carries markers and notes as comments, never as actions', () => {
    const { session, events } = new SessionBuilder()
      .marker('Start: repro')
      .click('Go')
      .note('Remember to check the total')
      .build();
    const repro = buildPlaywrightRepro(session, events, hasHar(session, events))!;
    expect(repro.text).toContain('// --- Start: repro');
    expect(repro.text).toContain('// Note');
    expect(repro.text).toContain('Remember to check the total');
  });

  it("skips another tab's actions and notes the gap, instead of mixing pages", () => {
    const { session, events } = new SessionBuilder().click('Go').build();
    const otherTabClick = {
      ...events[0]!,
      id: 'evt_other_tab',
      tabId: 999,
      t: events[0]!.t + 500,
      payload: {
        descriptor: { tag: 'button', text: 'Popup action', selector: '#popup' },
        modifiers: [],
      },
    } as SessionEvent;
    const all = [...events, otherTabClick];
    const repro = buildPlaywrightRepro(session, all, hasHar(session, all))!;
    expect(repro.text).toContain("only the primary tab's actions are");
    expect(repro.text).not.toContain('Popup action');
  });

  it('flags a click with no captured selector instead of guessing one', () => {
    const { session, events } = new SessionBuilder().click('Go').build();
    const noSelector: SessionEvent[] = events.map((e) => {
      if (e.type !== 'click') return e;
      const payload: ClickPayload = {
        ...e.payload,
        descriptor: { tag: e.payload.descriptor.tag, text: e.payload.descriptor.text },
      };
      return { ...e, payload };
    });
    const repro = buildPlaywrightRepro(session, noSelector, hasHar(session, noSelector))!;
    expect(repro.text).toContain('TODO');
    expect(repro.text).toContain('no selector captured');
    expect(repro.text).not.toContain('page.locator');
  });
});
