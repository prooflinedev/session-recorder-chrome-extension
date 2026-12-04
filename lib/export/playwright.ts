/**
 * Pure Playwright reproduction-test generator.
 *
 * Compiles untrimmed `Session` + `SessionEvent[]` into a runnable Playwright
 * TypeScript test starting point (`repro.spec.ts`). Side-effect free: no
 * `chrome`, DOM, network, or randomness.
 */

import { formatClock } from '@/lib/export/markdown';
import type {
  ElementDescriptor,
  Session,
  SessionEvent,
} from '@/lib/session/types';

export interface PlaywrightTestResult {
  code: string;
  warnings: string[];
  stepCount: number;
  hasRedactedInputs: boolean;
}

interface LocatorBuild {
  expr?: string;
  warning?: string;
}

const CLICKABLE_TEXT_TAGS = new Set(['button', 'a', 'summary']);
const FORM_TAGS = new Set(['input', 'textarea', 'select']);
const POPUP_MAX_GAP_MS = 5_000;
const POPUP_WAIT_TIMEOUT_MS = 5_000;
const TEXT_TRUNCATION_CAP = 80;

/** Escape a string for safe single-line JS comments. */
function safeComment(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/\*\//g, '* /').trim();
}

/**
 * Pure CSS identifier escaper (RFC-safe for `#id` selectors without requiring
 * `CSS.escape` in non-DOM environments).
 */
export function escapeCssIdent(value: string): string {
  if (!value) return '';
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    const code = value.charCodeAt(i);
    if (code === 0x0000) {
      out += '\uFFFD';
    } else if (
      (code >= 0x0001 && code <= 0x001f) ||
      code === 0x007f ||
      (i === 0 && code >= 0x0030 && code <= 0x0039) ||
      (i === 1 && code >= 0x0030 && code <= 0x0039 && value.charCodeAt(0) === 0x002d)
    ) {
      out += `\\${code.toString(16)} `;
    } else if (
      (i === 0 && code === 0x002d && value.length === 1) ||
      !/[a-zA-Z0-9_-]/.test(ch)
    ) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Escape a value inside a CSS double-quoted attribute selector `[name="..."]`. */
export function escapeCssAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ');
}

function implicitRoleFor(d: ElementDescriptor): string | undefined {
  if (d.role) return d.role;
  const tag = d.tag.toLowerCase();
  if (tag === 'button') return 'button';
  if (tag === 'a') return 'link';
  return undefined;
}

function buildLocator(pageVar: string, d: ElementDescriptor | undefined): LocatorBuild {
  if (!d || !d.tag) {
    return { warning: 'Missing element descriptor; manual locator required.' };
  }
  const tag = d.tag.toLowerCase();

  // 1. Explicit [data-testid="..."] synthesized by bestSelector
  if (d.selector?.startsWith('[data-testid=')) {
    return { expr: `${pageVar}.locator(${JSON.stringify(d.selector)})` };
  }

  // 2. Accessible role + accessible name
  const role = implicitRoleFor(d);
  const accName = (d.ariaLabel ?? d.text ?? '').trim();
  if (role && accName) {
    const exact = accName.length < TEXT_TRUNCATION_CAP ? ', exact: true' : '';
    return {
      expr: `${pageVar}.getByRole(${JSON.stringify(role)}, { name: ${JSON.stringify(accName)}${exact} })`,
    };
  }

  // 3. Accessible label on form controls
  if (FORM_TAGS.has(tag) && d.ariaLabel?.trim()) {
    return { expr: `${pageVar}.getByLabel(${JSON.stringify(d.ariaLabel.trim())})` };
  }

  // 4. ID or form-control name (CSS-escaped)
  if (d.id) {
    return { expr: `${pageVar}.locator(${JSON.stringify(`#${escapeCssIdent(d.id)}`)})` };
  }
  if (FORM_TAGS.has(tag) && d.name) {
    const attr = `${tag}[name="${escapeCssAttrValue(d.name)}"]`;
    return { expr: `${pageVar}.locator(${JSON.stringify(attr)})` };
  }

  // 5. Visible text on clickable elements (warn about potential ambiguity)
  if (CLICKABLE_TEXT_TAGS.has(tag) && d.text?.trim()) {
    const text = d.text.trim();
    const opts = text.length < TEXT_TRUNCATION_CAP ? ', { exact: true }' : '';
    return {
      expr: `${pageVar}.getByText(${JSON.stringify(text)}${opts})`,
      warning: `Text-only locator for <${tag}> (${JSON.stringify(text)}) may match multiple elements.`,
    };
  }

  // 6. Fragile CSS selector fallback
  if (d.selector) {
    return {
      expr: `${pageVar}.locator(${JSON.stringify(d.selector)})`,
      warning: `CSS fallback selector ${JSON.stringify(d.selector)} may be fragile.`,
    };
  }

  return { warning: `No reliable locator available for <${tag}>.` };
}

function isHttpUrl(url: string | undefined): url is string {
  return Boolean(url && /^https?:\/\//i.test(url));
}

function isUserActionOnTab(e: SessionEvent, tabId: number): boolean {
  return (
    e.tabId === tabId &&
    (e.type === 'click' || e.type === 'input' || e.type === 'key')
  );
}

/**
 * Look ahead from a `click` event to see if a `tab-opened` event was
 * unambiguously triggered by this click (same `openerTabId`, no intervening
 * user actions on that tab, within `POPUP_MAX_GAP_MS`).
 */
function findPairedTabOpened(
  events: readonly SessionEvent[],
  clickIndex: number,
  clickTabId: number,
  clickTime: number,
): number {
  for (let j = clickIndex + 1; j < events.length; j++) {
    const candidate = events[j]!;
    if (candidate.t - clickTime > POPUP_MAX_GAP_MS) break;
    if (candidate.type === 'tab-opened' && candidate.payload.openerTabId === clickTabId) {
      return j;
    }
    if (isUserActionOnTab(candidate, clickTabId)) break;
  }
  return -1;
}

function sanitizeEnvHint(d: ElementDescriptor | undefined): string {
  const raw = d?.name || d?.id || d?.ariaLabel || 'SECRET';
  const cleaned = raw
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return `TEST_${cleaned || 'SECRET'}`;
}

function clearInputsForPage(lastInputByKey: Map<string, string>, pageVar: string): void {
  const prefix = `${pageVar}:`;
  for (const key of lastInputByKey.keys()) {
    if (key.startsWith(prefix)) lastInputByKey.delete(key);
  }
}

export function buildPlaywrightTest(
  session: Session,
  events: readonly SessionEvent[],
): PlaywrightTestResult {
  const warnings: string[] = [];
  const warnSet = new Set<string>();
  const addWarning = (w: string) => {
    if (!warnSet.has(w)) {
      warnSet.add(w);
      warnings.push(w);
    }
  };

  const primaryTabId =
    session.tabs.find((t) => t.role === 'primary')?.tabId ?? events[0]?.tabId;
  const tabVars = new Map<number, string>();
  if (primaryTabId !== undefined) tabVars.set(primaryTabId, 'page');
  let nextPageIndex = 2;
  let usesContext = false;

  const lastUrlByTab = new Map<number, string>();
  const lastInputByKey = new Map<string, string>();
  const pairedTabOpenIndices = new Set<number>();
  const bodyLines: string[] = [];
  let stepCount = 0;
  let hasRedactedInputs = false;

  const initialUrl = isHttpUrl(session.initialUrl)
    ? session.initialUrl
    : session.tabs.find((t) => isHttpUrl(t.url))?.url;

  if (initialUrl) {
    bodyLines.push(`  await page.goto(${JSON.stringify(initialUrl)});`);
    if (primaryTabId !== undefined) lastUrlByTab.set(primaryTabId, initialUrl);
    stepCount++;
  } else {
    addWarning('Session has no HTTP/HTTPS initialUrl; add page.goto(...) manually.');
    bodyLines.push('  // TODO: add initial navigation: await page.goto("https://...");');
  }

  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (pairedTabOpenIndices.has(i)) continue;

    const tabId = e.tabId ?? primaryTabId;
    const pageVar = tabId !== undefined ? tabVars.get(tabId) : 'page';

    switch (e.type) {
      case 'nav':
      case 'spa-route': {
        if (!pageVar || !isHttpUrl(e.payload.url)) break;
        if (tabId !== undefined && lastUrlByTab.get(tabId) === e.payload.url) break;
        if (tabId !== undefined) lastUrlByTab.set(tabId, e.payload.url);
        clearInputsForPage(lastInputByKey, pageVar);
        bodyLines.push(
          `  await expect(${pageVar}).toHaveURL(${JSON.stringify(e.payload.url)});`,
        );
        stepCount++;
        break;
      }

      case 'click': {
        if (!pageVar) {
          addWarning(`Skipped click on unmapped tab ${String(tabId)}.`);
          bodyLines.push(
            `  // TODO: click occurred on unmapped tab ${String(tabId)} (${safeComment(e.payload.descriptor?.text ?? '')})`,
          );
          break;
        }
        const loc = buildLocator(pageVar, e.payload.descriptor);
        if (loc.warning) {
          addWarning(loc.warning);
          bodyLines.push(`  // Warning: ${safeComment(loc.warning)}`);
        }
        if (!loc.expr) {
          bodyLines.push(
            `  // TODO: click on <${safeComment(e.payload.descriptor?.tag ?? 'element')}> could not be localized`,
          );
          break;
        }

        const pairedIdx =
          tabId !== undefined ? findPairedTabOpened(events, i, tabId, e.t) : -1;
        if (pairedIdx >= 0) {
          const openEvt = events[pairedIdx]!;
          const newTabId = openEvt.tabId;
          const newVar = `page${nextPageIndex++}`;
          usesContext = true;
          pairedTabOpenIndices.add(pairedIdx);
          if (newTabId !== undefined) {
            tabVars.set(newTabId, newVar);
            if (openEvt.type === 'tab-opened' && isHttpUrl(openEvt.payload.url)) {
              lastUrlByTab.set(newTabId, openEvt.payload.url);
            }
          }
          bodyLines.push(
            `  const [${newVar}] = await Promise.all([`,
            `    context.waitForEvent('page', { timeout: ${POPUP_WAIT_TIMEOUT_MS} }),`,
            `    ${loc.expr}.click(),`,
            `  ]);`,
            `  await ${newVar}.waitForLoadState();`,
          );
          stepCount++;
          break;
        }

        clearInputsForPage(lastInputByKey, pageVar);
        bodyLines.push(`  await ${loc.expr}.click();`);
        stepCount++;
        break;
      }

      case 'input': {
        if (!pageVar) {
          addWarning(`Skipped input on unmapped tab ${String(tabId)}.`);
          break;
        }
        const loc = buildLocator(pageVar, e.payload.descriptor);
        if (loc.warning) {
          addWarning(loc.warning);
          bodyLines.push(`  // Warning: ${safeComment(loc.warning)}`);
        }
        if (!loc.expr) {
          bodyLines.push(
            `  // TODO: input on <${safeComment(e.payload.descriptor?.tag ?? 'input')}> could not be localized`,
          );
          break;
        }
        if (e.payload.redacted) {
          hasRedactedInputs = true;
          const envVar = sanitizeEnvHint(e.payload.descriptor);
          addWarning(`Redacted input detected (${envVar}); manual test value required.`);
          bodyLines.push(
            `  // TODO: supply value for redacted field`,
            `  // await ${loc.expr}.fill(process.env.${envVar} ?? '');`,
          );
          break;
        }
        const dedupKey = `${pageVar}:${loc.expr}`;
        if (lastInputByKey.get(dedupKey) === e.payload.value) break;
        lastInputByKey.set(dedupKey, e.payload.value);

        if (e.payload.inputType === 'select') {
          bodyLines.push(
            `  await ${loc.expr}.selectOption(${JSON.stringify(e.payload.value)});`,
          );
        } else {
          bodyLines.push(`  await ${loc.expr}.fill(${JSON.stringify(e.payload.value)});`);
        }
        stepCount++;
        break;
      }

      case 'key': {
        if (!pageVar) break;
        const loc = e.payload.descriptor
          ? buildLocator(pageVar, e.payload.descriptor)
          : undefined;
        if (loc?.expr) {
          if (loc.warning) {
            addWarning(loc.warning);
            bodyLines.push(`  // Warning: ${safeComment(loc.warning)}`);
          }
          bodyLines.push(`  await ${loc.expr}.press(${JSON.stringify(e.payload.key)});`);
        } else {
          bodyLines.push(
            `  await ${pageVar}.keyboard.press(${JSON.stringify(e.payload.key)});`,
          );
        }
        if (e.payload.key === 'Enter') {
          clearInputsForPage(lastInputByKey, pageVar);
        }
        stepCount++;
        break;
      }

      case 'tab-opened': {
        const newTabId = e.tabId;
        if (newTabId === undefined || tabVars.has(newTabId)) break;
        const newVar = `page${nextPageIndex++}`;
        usesContext = true;
        tabVars.set(newTabId, newVar);
        const url = isHttpUrl(e.payload.url) ? e.payload.url : undefined;
        const msg = `New tab (${newVar}) opened${url ? ` at ${url}` : ''} without an unambiguous trigger click.`;
        addWarning(msg);
        bodyLines.push(`  // TODO: ${safeComment(msg)}`);
        bodyLines.push(`  const ${newVar} = await context.newPage();`);
        if (url) {
          lastUrlByTab.set(newTabId, url);
          bodyLines.push(`  await ${newVar}.goto(${JSON.stringify(url)});`);
        }
        stepCount++;
        break;
      }

      case 'tab-switch': {
        const targetVar = tabVars.get(e.payload.toTabId);
        if (targetVar) {
          bodyLines.push(`  await ${targetVar}.bringToFront();`);
        } else {
          addWarning(`Switched to unmapped tab ${e.payload.toTabId}.`);
          bodyLines.push(
            `  // TODO: switched to unmapped tab ${e.payload.toTabId}${e.payload.toUrl ? ` (${safeComment(e.payload.toUrl)})` : ''}`,
          );
        }
        break;
      }

      case 'tab-closed': {
        if (tabId !== undefined && tabId !== primaryTabId) {
          const closedVar = tabVars.get(tabId);
          if (closedVar) {
            bodyLines.push(`  await ${closedVar}.close();`);
            tabVars.delete(tabId);
            lastUrlByTab.delete(tabId);
          }
        }
        break;
      }

      case 'marker': {
        bodyLines.push(
          `  // [${formatClock(e.t)}] MARKER: ${safeComment(e.payload.name)}`,
        );
        break;
      }

      case 'note': {
        bodyLines.push(
          `  // [${formatClock(e.t)}] NOTE: ${safeComment(e.payload.text)}`,
        );
        break;
      }

      case 'annotation': {
        const labels = e.payload.shapes
          .map((s) => s.text)
          .filter((t): t is string => Boolean(t?.trim()));
        if (labels.length > 0) {
          bodyLines.push(
            `  // [${formatClock(e.t)}] ANNOTATION: ${safeComment(labels.join(' | '))}`,
          );
        }
        break;
      }

      case 'error': {
        bodyLines.push(
          `  // [${formatClock(e.t)}] ERROR (${e.payload.origin}): ${safeComment(e.payload.message)}`,
        );
        break;
      }

      case 'net-request': {
        if (e.payload.failed || (typeof e.payload.status === 'number' && e.payload.status >= 400)) {
          const status = e.payload.failed
            ? e.payload.failureReason ?? 'failed'
            : String(e.payload.status);
          bodyLines.push(
            `  // [${formatClock(e.t)}] NETWORK ${safeComment(status)}: ${safeComment(e.payload.method)} ${safeComment(e.payload.url)}`,
          );
        }
        break;
      }

      default:
        break;
    }
  }

  if (stepCount <= (initialUrl ? 1 : 0)) {
    addWarning('No user interactions were recorded in this session.');
    bodyLines.push('  // No user interactions were recorded in this session.');
  }

  const fixtures = usesContext ? '{ page, context }' : '{ page }';
  const testName = session.name?.trim() || 'Recorded session reproduction';

  const code = [
    "import { test, expect } from '@playwright/test';",
    '',
    `test(${JSON.stringify(testName)}, async (${fixtures}) => {`,
    ...bodyLines,
    '});',
    '',
  ].join('\n');

  return { code, warnings, stepCount, hasRedactedInputs };
}
