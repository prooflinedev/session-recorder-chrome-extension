/**
 * Builds `repro.spec.ts`: a best-effort Playwright script that replays the
 * recorded navigations, clicks and fills, routed through the exported
 * `network.har` so it runs without touching the real backend.
 *
 * Built from the UNTRIMMED events, like the OpenAPI spec in `openapi.ts` —
 * L2/L3 strip selectors down to tag/text for the report, but the one artifact
 * whose whole job is driving a real page must not lose them. Whether to route
 * through `network.har` is still the caller's call (`hasHar`), since a level
 * that drops every request (static assets collapse away at L1+) must not
 * leave this script pointing at a file the zip never writes.
 *
 * A step the recorder has no selector for, or a value redaction hid, becomes
 * a `TODO` comment instead of a guess, the same "record the gap, don't fake
 * it" rule DEVELOPMENT.md states for degraded capture — likewise a `<select>`
 * gets `selectOption`, not `fill` (which Playwright rejects on it), and a
 * file input gets a `TODO` pointing at `files/`, since its captured "value"
 * is a browser-fabricated fake path, not a real one `setInputFiles` could use.
 */

import { checkedState } from '@/lib/session/events';
import type { ElementDescriptor, Session, SessionEvent } from '@/lib/session/types';
import { formatClock } from './markdown';

export interface ExportFile {
  path: string;
  text: string;
}

function header(skippedOtherTab: boolean): string {
  const lines = [
    '/**',
    ' * Best-effort reproduction generated from a Session Recorder recording.',
    ' * Selectors are the best-effort descriptors captured live; a redesigned page',
    ' * or a step with no captured selector can make this fail, so treat it as a',
    ' * starting point. Run from the folder this file was exported into:',
    ' *',
    ' *   npx playwright test repro.spec.ts',
  ];
  if (skippedOtherTab) {
    lines.push(
      ' *',
      " * This recording opened other tabs; only the primary tab's actions are",
      ' * scripted here.',
    );
  }
  lines.push(' */', '');
  return lines.join('\n');
}

function jsString(value: string): string {
  return JSON.stringify(value);
}

/** Short " <tag> \"label\"" fragment for a trailing comment. */
function describeTarget(d: ElementDescriptor | undefined): string {
  if (!d) return '';
  const label = d.text || d.ariaLabel || d.name || d.id;
  const normalized = label ? label.replace(/\s+/g, ' ').trim().slice(0, 40) : undefined;
  return normalized ? ` ${d.tag} "${normalized}"` : ` ${d.tag}`;
}

function locatorFor(d: ElementDescriptor | undefined): string | undefined {
  return d?.selector ? `page.locator(${jsString(d.selector)})` : undefined;
}

function isAction(e: SessionEvent): boolean {
  return e.type === 'click' || e.type === 'input' || e.type === 'nav' || e.type === 'spa-route';
}

/**
 * Returns null when there is no click, input or navigation to replay.
 *
 * `hasHar` must say whether `network.har` actually landed in this bundle
 * (`buildHar(session, trimmed) !== null` in bundle.ts) — NOT whether the raw
 * capture ever saw a request. A level that drops every net-request (static
 * assets collapse away at L1+) would otherwise leave this script routing
 * through a `network.har` the zip never writes.
 */
export function buildPlaywrightRepro(
  session: Session,
  events: SessionEvent[],
  hasHar: boolean,
): ExportFile | null {
  // A single Playwright `page` fixture maps to one browser tab, so only the
  // primary tab's events are scriptable here; a session with no recorded
  // tabs (e.g. a test fixture) scripts everything instead of nothing.
  const primaryTabId = session.tabs.find((t) => t.role === 'primary')?.tabId;
  const inScope = (e: SessionEvent): boolean =>
    primaryTabId === undefined || e.tabId === undefined || e.tabId === primaryTabId;

  const ordered = events.slice().sort((a, b) => a.t - b.t);
  const scoped = ordered.filter(inScope);
  if (!scoped.some(isAction)) return null;
  const skippedOtherTab = ordered.some((e) => !inScope(e) && isAction(e));

  const body: string[] = [`  await page.goto(${jsString(session.initialUrl)});`];
  let lastUrl: string = session.initialUrl;

  for (const e of scoped) {
    const at = `[${formatClock(e.t)}]`;
    switch (e.type) {
      case 'marker':
        body.push(`\n  // --- ${e.payload.name} ${at} ---`);
        break;
      case 'note':
        body.push(`  // Note ${at}: ${e.payload.text.replace(/\s+/g, ' ').trim()}`);
        break;
      case 'nav':
      case 'spa-route':
        if (e.payload.url !== lastUrl) {
          body.push(`  await page.goto(${jsString(e.payload.url)}); // ${at}`);
          lastUrl = e.payload.url;
        }
        break;
      case 'click': {
        const loc = locatorFor(e.payload.descriptor);
        body.push(
          loc
            ? `  await ${loc}.click(); // ${at}${describeTarget(e.payload.descriptor)}`
            : `  // TODO ${at}: click on${describeTarget(e.payload.descriptor)} (no selector captured)`,
        );
        break;
      }
      case 'input': {
        const d = e.payload.descriptor;
        if (e.payload.redacted) {
          body.push(`  // TODO ${at}: fill the redacted value into${describeTarget(d)}`);
          break;
        }
        if (e.payload.inputType === 'file') {
          // The captured value is a browser-fabricated fake path, not a real
          // file location, and attaching one needs `setInputFiles`, not
          // `fill`. The actual bytes are under files/ in this export.
          body.push(
            `  // TODO ${at}: attach a file to${describeTarget(d)} with setInputFiles() — see files/ in this export`,
          );
          break;
        }
        const loc = locatorFor(d);
        if (!loc) {
          body.push(
            `  // TODO ${at}: set${describeTarget(d)} to ${jsString(e.payload.value)} (no selector captured)`,
          );
          break;
        }
        if (e.payload.inputType === 'select') {
          body.push(`  await ${loc}.selectOption(${jsString(e.payload.value)}); // ${at}`);
          break;
        }
        const state = checkedState(e.payload);
        body.push(
          state
            ? `  await ${loc}.setChecked(${state === 'checked'}); // ${at}`
            : `  await ${loc}.fill(${jsString(e.payload.value)}); // ${at}`,
        );
        break;
      }
      default:
        break;
    }
  }

  const lines = [
    `import { test } from '@playwright/test';`,
    '',
    `test('replay recorded session', async ({ page }) => {`,
    ...(hasHar
      ? [
          `  await page.routeFromHAR('network.har', {`,
          `    url: '**/*',`,
          `    update: false,`,
          `    notFound: 'fallback',`,
          `  });`,
          '',
        ]
      : []),
    ...body,
    `});`,
  ];

  return { path: 'repro.spec.ts', text: header(skippedOtherTab) + '\n' + lines.join('\n') + '\n' };
}
