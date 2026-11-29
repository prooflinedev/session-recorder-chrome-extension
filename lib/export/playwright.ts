/**
 * Playwright & Cypress test reproduction script generation.
 *
 * Compiles a recorded session (DOM interactions, navigation, console errors,
 * and network requests) into an executable test script (`reproduce.spec.ts`).
 *
 * Integrates with the exported `network.har` via Playwright's `page.routeFromHAR`
 * so tests replay captured API responses offline without hitting live backends.
 */

import type {
  ElementDescriptor,
  Session,
  SessionEvent,
} from '@/lib/session/types';

export interface PlaywrightOptions {
  /** Relative path to the HAR file to replay. Defaults to 'network.har'. */
  harPath?: string;
  /** Whether to route network requests through the HAR file. Default true if net-requests present. */
  useHar?: boolean;
  /** Whether to append reproduction assertions for captured errors. Default true. */
  includeAssertions?: boolean;
  /** Viewport size to configure for the test. Default { width: 1280, height: 720 }. */
  viewport?: { width: number; height: number };
  /** Describe title. Defaults to session name or 'Bug reproduction'. */
  describeTitle?: string;
  /** Test title. Defaults to 'reproduce recorded session'. */
  testTitle?: string;
}

export interface CypressOptions {
  /** Viewport size to configure for the test. Default { width: 1280, height: 720 }. */
  viewport?: { width: number; height: number };
  /** Describe title. Defaults to session name or 'Bug reproduction'. */
  describeTitle?: string;
  /** Test title. Defaults to 'reproduce recorded session'. */
  testTitle?: string;
}

const STANDARD_ARIA_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'combobox',
  'textbox',
  'heading',
  'tab',
  'menuitem',
  'option',
]);

function escapeCssIdentifier(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/([\0-\x1f\x7f]|^-?\d|^-$|[^\w\u00a0-\uffff-])/g, (ch, offset) => {
    if (ch === '\0') return '\ufffd';
    if (/^[\0-\x1f\x7f]$/.test(ch)) return `\\${ch.charCodeAt(0).toString(16)} `;
    if (offset === 0 && /^-\d$/.test(ch)) return `-\\${ch.charCodeAt(1).toString(16)} `;
    if (offset === 0 && /^\d$/.test(ch)) return `\\${ch.charCodeAt(0).toString(16)} `;
    if (offset === 0 && ch === '-') return '\\-';
    return `\\${ch}`;
  });
}

function escapeCssAttributeValue(value: string): string {
  return value.replace(/(["\\])/g, '\\$1');
}

/**
 * Resolves an ElementDescriptor into an idiomatic Playwright locator expression.
 */
export function formatPlaywrightLocator(
  desc?: ElementDescriptor,
  pageVar = 'page',
): string {
  if (!desc) return `${pageVar}.locator('body')`;

  // 1. [data-testid="..."] selector
  if (desc.selector) {
    const testIdMatch = desc.selector.match(/^\[data-testid=["']([^"']+)["']\]$/);
    if (testIdMatch) {
      return `${pageVar}.getByTestId(${JSON.stringify(testIdMatch[1])})`;
    }
  }

  // 2. ID selector
  if (desc.id) {
    return `${pageVar}.locator(${JSON.stringify(`#${escapeCssIdentifier(desc.id)}`)})`;
  }

  // 3. Accessible role with accessible text
  if (desc.role && STANDARD_ARIA_ROLES.has(desc.role.toLowerCase()) && desc.text) {
    return `${pageVar}.getByRole(${JSON.stringify(desc.role.toLowerCase())}, { name: ${JSON.stringify(desc.text)} })`;
  }

  // 4. Form control or accessible label
  if (desc.ariaLabel) {
    return `${pageVar}.getByLabel(${JSON.stringify(desc.ariaLabel)})`;
  }

  // 5. Name attribute
  if (desc.name) {
    return `${pageVar}.locator(${JSON.stringify(`[name="${escapeCssAttributeValue(desc.name)}"]`)})`;
  }

  // 6. Extracted CSS selector
  if (desc.selector) {
    return `${pageVar}.locator(${JSON.stringify(desc.selector)})`;
  }

  // 7. Role fallback for button/anchor tags with visible text
  const tag = (desc.tag || '').toLowerCase();
  if ((tag === 'button' || tag === 'a') && desc.text) {
    const role = tag === 'a' ? 'link' : 'button';
    return `${pageVar}.getByRole(${JSON.stringify(role)}, { name: ${JSON.stringify(desc.text)} })`;
  }

  // 8. Visible text fallback
  if (desc.text) {
    return `${pageVar}.getByText(${JSON.stringify(desc.text)})`;
  }

  // 9. Element tag fallback
  return `${pageVar}.locator(${JSON.stringify(desc.tag || 'body')})`;
}

/**
 * Resolves an ElementDescriptor into an idiomatic Cypress selector expression.
 */
export function formatCypressSelector(desc?: ElementDescriptor): {
  method: 'get' | 'contains';
  arg: string;
} {
  if (!desc) return { method: 'get', arg: 'body' };
  if (desc.id) return { method: 'get', arg: `#${escapeCssIdentifier(desc.id)}` };
  if (desc.selector) return { method: 'get', arg: desc.selector };
  if (desc.name) return { method: 'get', arg: `[name="${escapeCssAttributeValue(desc.name)}"]` };
  if (desc.ariaLabel) return { method: 'get', arg: `[aria-label="${escapeCssAttributeValue(desc.ariaLabel)}"]` };
  if (desc.text) return { method: 'contains', arg: desc.text };
  return { method: 'get', arg: desc.tag || 'body' };
}

function sanitizeComment(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
}

function describeElement(desc?: ElementDescriptor): string {
  if (!desc) return 'element';
  if (desc.text) return `"${sanitizeComment(desc.text)}"`;
  if (desc.ariaLabel) return `"${sanitizeComment(desc.ariaLabel)}"`;
  if (desc.name) return `[name="${sanitizeComment(desc.name)}"]`;
  if (desc.id) return `#${sanitizeComment(desc.id)}`;
  if (desc.selector) return sanitizeComment(desc.selector);
  return sanitizeComment(desc.tag || 'element');
}

function normalizeKeyToken(token: string): string {
  const lower = token.toLowerCase();
  if (lower === 'ctrl' || lower === 'control') return 'Control';
  if (lower === 'meta' || lower === 'cmd' || lower === 'command') return 'Meta';
  if (lower === 'alt' || lower === 'option') return 'Alt';
  if (lower === 'shift') return 'Shift';
  return token;
}

function normalizeChord(key: string, modifiers?: string[]): string {
  if (key === ' ') key = 'Space';
  let isLiteralPlus = false;
  let trimmedKey = key.trim();
  if (trimmedKey === '+') {
    isLiteralPlus = true;
    trimmedKey = '';
  } else if (trimmedKey.endsWith('++')) {
    isLiteralPlus = true;
    trimmedKey = trimmedKey.slice(0, -2);
  } else if (trimmedKey.endsWith('+') && trimmedKey.length > 1) {
    isLiteralPlus = true;
    trimmedKey = trimmedKey.slice(0, -1);
  }

  const rawParts = trimmedKey.split('+').map((p) => p.trim()).filter(Boolean);
  const normalizedParts = rawParts.map(normalizeKeyToken);
  const lastKey = isLiteralPlus ? '+' : (normalizedParts.pop() || '');
  const existingMods = new Set(normalizedParts.map((p) => p.toLowerCase()));
  const extraMods = (modifiers || [])
    .map(normalizeKeyToken)
    .filter((m) => !existingMods.has(m.toLowerCase()) && m.toLowerCase() !== lastKey.toLowerCase());
  const allMods = [...normalizedParts, ...extraMods];
  return allMods.length > 0 ? `${allMods.join('+')}+${lastKey}` : lastKey;
}

/**
 * Coalesces consecutive input events targeting the same element so the script
 * only issues the final intended text fill.
 */
function coalesceEvents(events: SessionEvent[]): SessionEvent[] {
  const result: SessionEvent[] = [];
  for (let i = 0; i < events.length; i++) {
    const current = events[i]!;
    if (current.type === 'input') {
      const next = events[i + 1];
      if (
        next &&
        next.type === 'input' &&
        next.payload.descriptor?.selector &&
        next.payload.descriptor.selector === current.payload.descriptor?.selector
      ) {
        continue;
      }
    }
    result.push(current);
  }
  return result;
}

/**
 * Compiles a session and event log into a complete Playwright test suite (`reproduce.spec.ts`).
 */
export function buildPlaywrightScript(
  session: Session,
  events: SessionEvent[],
  options: PlaywrightOptions = {},
): string {
  const {
    harPath = 'network.har',
    includeAssertions = true,
    viewport = { width: 1280, height: 720 },
    describeTitle = session.name || 'Bug reproduction',
    testTitle = 'reproduce recorded session',
  } = options;

  const hasNetRequests = events.some((e) => e.type === 'net-request');
  const useHar = options.useHar ?? hasNetRequests;

  const capturedErrors: string[] = [];
  for (const e of events) {
    if (e.type === 'error') {
      capturedErrors.push(e.payload.message);
    } else if (e.type === 'console' && e.payload.level === 'error') {
      capturedErrors.push(e.payload.text);
    } else if (e.type === 'net-request' && (e.payload.failed || (e.payload.status ?? 0) >= 400)) {
      const status = e.payload.status ? `${e.payload.status} ` : '';
      capturedErrors.push(`${e.payload.method} ${e.payload.url} -> ${status}${e.payload.failureReason || 'Failed'}`);
    }
  }

  const lines: string[] = [];
  lines.push("import { test, expect } from '@playwright/test';");
  lines.push('');
  lines.push(`test.describe(${JSON.stringify(describeTitle)}, () => {`);
  lines.push(`  test(${JSON.stringify(testTitle)}, async ({ page }) => {`);

  // Error listeners
  if (includeAssertions) {
    lines.push('    // Diagnostic listeners to capture console errors, unhandled exceptions, and failed requests');
    lines.push('    const consoleErrors: string[] = [];');
    lines.push("    page.on('console', (msg) => {");
    lines.push("      if (msg.type() === 'error') consoleErrors.push(msg.text());");
    lines.push('    });');
    lines.push('    const pageErrors: Error[] = [];');
    lines.push("    page.on('pageerror', (err) => pageErrors.push(err));");
    lines.push('    const failedResponses: number[] = [];');
    lines.push("    page.on('response', (res) => {");
    lines.push('      if (res.status() >= 400) failedResponses.push(res.status());');
    lines.push('    });');
    lines.push('    const failedRequests: string[] = [];');
    lines.push("    page.on('requestfailed', (req) => {");
    lines.push('      failedRequests.push(req.url());');
    lines.push('    });');
    lines.push('');
  }

  // Network mocking via HAR
  if (useHar) {
    lines.push('    // Replay captured network responses headlessly from the session HAR archive');
    lines.push(`    await page.routeFromHAR(${JSON.stringify(harPath)}, {`);
    lines.push('      update: false,');
    lines.push("      notFound: 'fallback',");
    lines.push('    });');
    lines.push('');
  }

  // Set viewport
  lines.push(`    await page.setViewportSize({ width: ${viewport.width}, height: ${viewport.height} });`);

  // Initial navigation
  let currentUrl = session.initialUrl;
  if (session.initialUrl) {
    lines.push(`    await page.goto(${JSON.stringify(session.initialUrl)});`);
  }

  // Coalesce rapid typing / consecutive inputs
  const cleanedEvents = coalesceEvents(events);

  for (const e of cleanedEvents) {
    switch (e.type) {
      case 'nav': {
        const nextUrl = e.payload.url;
        if (nextUrl && nextUrl !== currentUrl) {
          lines.push(`    await page.goto(${JSON.stringify(nextUrl)});`);
          currentUrl = nextUrl;
        }
        break;
      }

      case 'spa-route': {
        const nextUrl = e.payload.url;
        if (nextUrl && nextUrl !== currentUrl) {
          lines.push(`    // Client navigation to ${sanitizeComment(nextUrl)}`);
          lines.push(`    await page.waitForURL(${JSON.stringify(nextUrl)});`);
          currentUrl = nextUrl;
        }
        break;
      }

      case 'click': {
        const desc = e.payload.descriptor;
        const locator = formatPlaywrightLocator(desc, 'page');
        const opts: string[] = [];

        if (e.payload.button === 2) {
          opts.push("button: 'right'");
        } else if (e.payload.button === 1) {
          opts.push("button: 'middle'");
        }

        if (e.payload.modifiers && e.payload.modifiers.length > 0) {
          const mods = e.payload.modifiers.map(normalizeKeyToken);
          opts.push(`modifiers: [${mods.map((m) => JSON.stringify(m)).join(', ')}]`);
        }

        const optsStr = opts.length > 0 ? `{ ${opts.join(', ')} }` : '';
        lines.push(`    // Click ${describeElement(desc)}`);
        lines.push(`    await ${locator}.click(${optsStr});`);
        break;
      }

      case 'input': {
        const desc = e.payload.descriptor;
        const locator = formatPlaywrightLocator(desc, 'page');
        const isCheckbox = e.payload.inputType === 'checkbox';
        const isRadio = e.payload.inputType === 'radio';

        if (isRadio) {
          lines.push(`    // Select radio ${describeElement(desc)}`);
          lines.push(`    await ${locator}.check();`);
        } else if (isCheckbox) {
          const checked = e.payload.value === 'true';
          lines.push(`    // ${checked ? 'Check' : 'Uncheck'} ${describeElement(desc)}`);
          lines.push(`    await ${locator}.${checked ? 'check' : 'uncheck'}();`);
        } else if (e.payload.redacted) {
          lines.push(`    // Fill ${describeElement(desc)} (redacted secret)`);
          lines.push(`    await ${locator}.fill('«redacted»');`);
        } else {
          lines.push(`    // Fill ${describeElement(desc)}`);
          lines.push(`    await ${locator}.fill(${JSON.stringify(e.payload.value)});`);
        }
        break;
      }

      case 'key': {
        const { key, modifiers, descriptor } = e.payload;
        if (key) {
          const chord = normalizeChord(key, modifiers);
          const hasTarget = descriptor && Boolean(
            descriptor.selector || descriptor.id || descriptor.name || descriptor.role || descriptor.ariaLabel || descriptor.text,
          );
          if (hasTarget) {
            const locator = formatPlaywrightLocator(descriptor, 'page');
            lines.push(`    await ${locator}.press(${JSON.stringify(chord)});`);
          } else {
            lines.push(`    await page.keyboard.press(${JSON.stringify(chord)});`);
          }
        }
        break;
      }

      case 'scroll': {
        const { container, to } = e.payload;
        if (!container || container === 'window') {
          lines.push(`    await page.evaluate(() => window.scrollTo(${to.x}, ${to.y}));`);
        } else {
          lines.push(
            `    await page.locator(${JSON.stringify(container)}).evaluate((el) => el.scrollTo(${to.x}, ${to.y}));`,
          );
        }
        break;
      }

      case 'hover': {
        const desc = e.payload.descriptor;
        const locator = formatPlaywrightLocator(desc, 'page');
        lines.push(`    // Hover over ${describeElement(desc)}`);
        lines.push(`    await ${locator}.hover();`);
        break;
      }

      case 'text-select': {
        if (!e.payload.cleared && e.payload.text) {
          lines.push(`    // Highlighted text: "${sanitizeComment(e.payload.text)}"`);
        }
        break;
      }

      case 'marker': {
        const markerName = sanitizeComment(
          e.payload.name || (e.payload as { label?: string }).label || 'Bug checkpoint',
        );
        lines.push(`    // Marker: ${JSON.stringify(markerName)}`);
        break;
      }

      case 'note': {
        lines.push(`    // Note: ${JSON.stringify(sanitizeComment(e.payload.text))}`);
        break;
      }

      case 'annotation': {
        const shapeText = sanitizeComment(
          e.payload.shapes
            .map((s) => s.text)
            .filter(Boolean)
            .join(', '),
        );
        const label = shapeText
          ? `Annotation: ${JSON.stringify(shapeText)}`
          : 'Annotation markup on screen';
        lines.push(`    // ${label}`);
        break;
      }

      default:
        break;
    }
  }

  // Reproduction assertions
  if (includeAssertions) {
    lines.push('');
    if (capturedErrors.length > 0) {
      lines.push('    // Reproduction verification: ensure recorded errors were triggered during execution');
      lines.push('    // Recorded error signatures:');
      const uniqueErrors = Array.from(new Set(capturedErrors)).slice(0, 5);
      for (const err of uniqueErrors) {
        lines.push(`    //  * ${sanitizeComment(err)}`);
      }
      lines.push('    expect(pageErrors.length + consoleErrors.length + failedResponses.length + failedRequests.length).toBeGreaterThan(0);');
    } else {
      lines.push('    // Completed session reproduction without unhandled errors');
      const expectedUrl = currentUrl || session.initialUrl;
      if (expectedUrl) {
        lines.push(`    await expect(page).toHaveURL(${JSON.stringify(expectedUrl)});`);
      }
    }
  }

  lines.push('  });');
  lines.push('});');
  lines.push('');

  return lines.join('\n');
}

/**
 * Compiles a session and event log into a Cypress test script (`reproduce.cy.ts`).
 */
export function buildCypressScript(
  session: Session,
  events: SessionEvent[],
  options: CypressOptions = {},
): string {
  const {
    viewport = { width: 1280, height: 720 },
    describeTitle = session.name || 'Bug reproduction',
    testTitle = 'reproduce recorded session',
  } = options;

  const lines: string[] = [];
  lines.push(`describe(${JSON.stringify(describeTitle)}, () => {`);
  lines.push(`  it(${JSON.stringify(testTitle)}, () => {`);
  lines.push(`    cy.viewport(${viewport.width}, ${viewport.height});`);

  let visitedUrl = session.initialUrl;
  if (session.initialUrl) {
    lines.push(`    cy.visit(${JSON.stringify(session.initialUrl)});`);
  }

  const cleanedEvents = coalesceEvents(events);

  for (const e of cleanedEvents) {
    switch (e.type) {
      case 'nav': {
        if (e.payload.url && e.payload.url !== visitedUrl) {
          lines.push(`    cy.visit(${JSON.stringify(e.payload.url)});`);
          visitedUrl = e.payload.url;
        }
        break;
      }

      case 'click': {
        const { method, arg } = formatCypressSelector(e.payload.descriptor);
        if (method === 'contains') {
          lines.push(`    cy.contains(${JSON.stringify(arg)}).click();`);
        } else {
          lines.push(`    cy.get(${JSON.stringify(arg)}).click();`);
        }
        break;
      }

      case 'input': {
        const { method, arg } = formatCypressSelector(e.payload.descriptor);
        const sel = method === 'contains' ? `cy.contains(${JSON.stringify(arg)})` : `cy.get(${JSON.stringify(arg)})`;
        const isCheckbox = e.payload.inputType === 'checkbox';
        const isRadio = e.payload.inputType === 'radio';

        if (isRadio) {
          lines.push(`    ${sel}.check();`);
        } else if (isCheckbox) {
          const checked = e.payload.value === 'true';
          lines.push(`    ${sel}.${checked ? 'check' : 'uncheck'}();`);
        } else if (e.payload.redacted) {
          lines.push(`    ${sel}.clear().type('«redacted»', { parseSpecialCharSequences: false });`);
        } else if (!e.payload.value) {
          lines.push(`    ${sel}.clear();`);
        } else {
          lines.push(`    ${sel}.clear().type(${JSON.stringify(e.payload.value)}, { parseSpecialCharSequences: false });`);
        }
        break;
      }

      case 'marker': {
        const markerName = sanitizeComment(
          e.payload.name || (e.payload as { label?: string }).label || 'Checkpoint',
        );
        lines.push(`    // Marker: ${JSON.stringify(markerName)}`);
        break;
      }

      case 'note': {
        lines.push(`    // Note: ${JSON.stringify(sanitizeComment(e.payload.text))}`);
        break;
      }

      default:
        break;
    }
  }

  lines.push('  });');
  lines.push('});');
  lines.push('');

  return lines.join('\n');
}
