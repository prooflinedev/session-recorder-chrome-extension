/**
 * Builds `repro.spec.ts`: a Playwright test that replays the clicks, typing, key
 * presses and navigations of a recording's primary tab.
 *
 * It reads the same trimmed, already-redacted events as `session.json`, so it
 * never shows more than the rest of the zip. A value the recorder redacted is
 * read from an environment variable the script names, and the script refuses
 * to run until it is set. Annotations, notes, markers, narration and page
 * errors become comments at the moment they happened, so the script shows where
 * the reporter saw the problem. The same events always produce the same script.
 */

import { REDACTED } from '@/lib/capture/redaction';
import type {
  ElementDescriptor,
  Session,
  SessionEvent,
  VerbosityLevel,
} from '@/lib/session/types';
import { formatClock } from './markdown';

const LEVEL_LABELS: Record<VerbosityLevel, string> = {
  L0: 'Full',
  L1: 'Standard',
  L2: 'Compact',
  L3: 'Minimal',
};

/** Visible text is capped at 80 characters at capture, so a full-length name may be cut. */
const TEXT_CAP = 80;
/** Longest comment text taken from one event. */
const COMMENT_CAP = 200;
/** Navigations Chrome starts on its own or from the address bar, which a replay repeats with `goto`. */
const GOTO_TRANSITIONS = new Set([
  'typed',
  'auto_bookmark',
  'generated',
  'keyword',
  'start_page',
]);
/** Roles an element has without a `role` attribute, by tag. */
const IMPLICIT_ROLES: Record<string, string> = {
  button: 'button',
  a: 'link',
  select: 'combobox',
  textarea: 'textbox',
  summary: 'button',
};
/** `<input type>` values with a role Playwright can name. */
const INPUT_ROLES: Record<string, string> = {
  button: 'button',
  submit: 'button',
  reset: 'button',
  checkbox: 'checkbox',
  radio: 'radio',
  email: 'textbox',
  search: 'searchbox',
  tel: 'textbox',
  text: 'textbox',
  url: 'textbox',
  number: 'spinbutton',
};
/** Roles whose accessible name comes from their own text content. */
const NAMED_BY_CONTENT = new Set([
  'button',
  'link',
  'tab',
  'menuitem',
  'option',
  'heading',
]);
const MODIFIER_KEYS: Record<string, string> = {
  ctrl: 'Control',
  shift: 'Shift',
  alt: 'Alt',
  meta: 'Meta',
};
const MOUSE_BUTTONS: Record<number, string> = { 1: 'middle', 2: 'right' };

interface Step {
  /** Comment lines, without the `//` prefix. */
  comments: string[];
  /** One statement, or none for a comment-only step. */
  code?: string;
  /** Locator of a `fill`, so a later fill of the same field replaces it. */
  fillOf?: string;
  /** URL pattern of an assertion, so a repeated assertion is dropped. */
  urlOf?: string;
}

interface Secret {
  name: string;
  field: string;
}

/** Returns null when the events contain no step to replay. */
export function buildPlaywrightRepro(
  session: Session,
  events: SessionEvent[],
  level: VerbosityLevel = 'L0',
): string | null {
  const start = startUrl(session, events);
  const primary = session.tabs.find((tab) => tab.role === 'primary')?.tabId;
  const onPrimary = (e: SessionEvent) =>
    primary === undefined || e.tabId === undefined || e.tabId === primary;
  // A new tab's opening is recorded on that tab, but the comment belongs here.
  const ordered = [...events]
    .sort((a, b) => a.t - b.t)
    .filter((e) => onPrimary(e) || e.type === 'tab-opened');
  const otherTabSteps = events.filter(
    (e) =>
      !onPrimary(e) && (e.type === 'click' || e.type === 'input' || e.type === 'key'),
  ).length;
  const builder = new ScriptBuilder(start.origin, ambiguousLocators(ordered));
  let actions = 0;
  let startSeen = false;

  for (const e of ordered) {
    const clock = `[${formatClock(e.t)}]`;
    switch (e.type) {
      case 'click': {
        const d = e.payload.descriptor;
        // `selectOption` and `fill` replay these from their input events.
        if (d.tag === 'select' || d.tag === 'option') break;
        const target = builder.locate(d, clock, `click ${labelOf(d)}`);
        if (!target) break;
        const options = clickOptions(e.payload.modifiers, e.payload.button);
        builder.push({ comments: [clock], code: `await ${target}.click(${options});` });
        actions++;
        break;
      }
      case 'input': {
        const { descriptor: d, inputType, value } = e.payload;
        // The click on a checkbox or radio button already changed it.
        if (inputType === 'checkbox' || inputType === 'radio') break;
        if (inputType === 'file') {
          builder.push({
            comments: [
              `${clock} TODO: the reporter chose a file for ${labelOf(d)}; attach one with setInputFiles.`,
            ],
          });
          break;
        }
        const target = builder.locate(d, clock, `fill ${labelOf(d)}`, inputType);
        if (!target) break;
        const secret = e.payload.redacted || value.includes(REDACTED);
        const text = secret ? builder.secret(target, d) : lit(value);
        const method = inputType === 'select' ? 'selectOption' : 'fill';
        builder.push({
          comments: [secret ? `${clock} The recorder redacted this value.` : clock],
          code: `await ${target}.${method}(${text});`,
          fillOf: target,
        });
        actions++;
        break;
      }
      case 'key': {
        const key = playwrightKey(e.payload.key);
        const d = e.payload.descriptor;
        const focused = d && d.tag !== 'body' && d.tag !== 'html';
        const target = focused ? builder.locate(d, clock, `press ${key}`) : null;
        if (focused && !target) break;
        builder.push({
          comments: [clock],
          code: target
            ? `await ${target}.press(${lit(key)});`
            : `await page.keyboard.press(${lit(key)});`,
        });
        actions++;
        break;
      }
      case 'nav': {
        const { url, transitionType } = e.payload;
        // The commit of the page the recording started on is the opening `goto`.
        if (!startSeen && actions === 0 && sameUrl(url, start.url)) {
          startSeen = true;
          break;
        }
        startSeen = true;
        if (transitionType === 'reload') {
          builder.push({
            comments: [`${clock} The reporter reloaded the page.`],
            code: 'await page.reload();',
          });
        } else if (transitionType && GOTO_TRANSITIONS.has(transitionType)) {
          builder.push({
            comments: [`${clock} The reporter opened this address.`],
            code: builder.goto(url),
          });
        } else {
          builder.expectUrl(url, clock);
        }
        actions++;
        break;
      }
      case 'spa-route':
        builder.expectUrl(e.payload.url, clock);
        break;
      case 'tab-opened':
        builder.push({
          comments: [
            `${clock} The page opened another tab${e.payload.url ? ` at ${oneLine(e.payload.url)}` : ''}. Steps there are not replayed.`,
          ],
        });
        break;
      case 'annotation':
        builder.push({ comments: annotationComments(e.payload.shapes, clock) });
        break;
      case 'note':
        builder.push({ comments: [`${clock} Note: ${oneLine(e.payload.text)}`] });
        break;
      case 'marker':
        builder.push({ comments: [`${clock} Marker: ${oneLine(e.payload.name)}`] });
        break;
      case 'voice-segment': {
        const said = e.payload.transcript?.trim();
        if (said && !e.payload.dictation)
          builder.push({
            comments: [`${clock} The reporter said: "${oneLine(said)}"`],
          });
        break;
      }
      case 'error':
        builder.push({
          comments: [
            `${clock} Page error (${e.payload.origin}): ${oneLine(e.payload.message)}`,
          ],
        });
        break;
      default:
        break;
    }
  }

  if (actions === 0) return null;
  return builder.render(session, start, level, otherTabSteps);
}

// ---------------------------------------------------------------------------
// Script assembly
// ---------------------------------------------------------------------------

class ScriptBuilder {
  private readonly steps: Step[] = [];
  private readonly secrets = new Map<string, Secret>();
  private unlocated = 0;

  constructor(
    private readonly origin: string,
    /** Readable locators that more than one recorded element would share. */
    private readonly ambiguous: Set<string>,
  ) {}

  push(step: Step): void {
    const last = this.steps[this.steps.length - 1];
    // Typing settles into several input events; the field's last value wins.
    if (step.fillOf && last?.fillOf === step.fillOf) {
      this.steps[this.steps.length - 1] = step;
      return;
    }
    if (step.urlOf && last?.urlOf === step.urlOf) return;
    this.steps.push(step);
  }

  /** A Playwright locator expression, or null after leaving a TODO comment. */
  locate(
    d: ElementDescriptor,
    clock: string,
    action: string,
    inputType?: string,
  ): string | null {
    const locator = locatorFor(d, inputType);
    // Two elements with one name would make the replay fail Playwright's strict
    // matching; their recorded selectors tell them apart.
    if (locator && this.ambiguous.has(locator) && d.selector)
      return `page.locator(${lit(d.selector)})`;
    if (locator) return locator;
    this.unlocated++;
    this.push({
      comments: [`${clock} TODO: ${action}; the recording kept no way to find it.`],
    });
    return null;
  }

  /** A `secret(...)` call for a redacted value, one variable per field. */
  secret(locator: string, d: ElementDescriptor): string {
    let entry = this.secrets.get(locator);
    if (!entry) {
      const base = `REPRO_${envSlug(d.ariaLabel || d.name || d.id || 'input')}`;
      const taken = new Set([...this.secrets.values()].map((s) => s.name));
      let name = base;
      for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
      entry = { name, field: labelOf(d) };
      this.secrets.set(locator, entry);
    }
    return `secret(${lit(entry.name)}, ${lit(entry.field)})`;
  }

  goto(url: string): string {
    return `await page.goto(url(${lit(this.relative(stripRedactedQuery(url)))}));`;
  }

  expectUrl(url: string, clock: string): void {
    const target = this.relative(url);
    this.push({
      comments: [`${clock} The page moved to ${oneLine(pathOf(url))}.`],
      code: `await expect(page).toHaveURL(at(${lit(target)}));`,
      urlOf: pathOf(url),
    });
  }

  /** Same-origin URLs become paths, so `REPRO_BASE_URL` can point the replay elsewhere. */
  private relative(url: string): string {
    try {
      const parsed = new URL(url);
      if (parsed.origin === this.origin)
        return parsed.pathname + parsed.search + parsed.hash;
    } catch {
      // Not absolute; keep it as recorded.
    }
    return url;
  }

  render(
    session: Session,
    start: { url: string; origin: string },
    level: VerbosityLevel,
    otherTabSteps: number,
  ): string {
    const header: string[] = [
      `Replays "${oneLine(session.name)}", recorded with Session Recorder by Proofline`,
      `on ${new Date(session.startedAt).toISOString()} and exported at the ${LEVEL_LABELS[level]} level.`,
      '',
      'Run it with Playwright:',
      '  npm install --save-dev @playwright/test && npx playwright install chromium',
      '  npx playwright test repro.spec.ts --headed',
      '',
      'Set REPRO_BASE_URL to replay against another host, such as http://localhost:3000.',
      'Comments mark what the reporter saw; the test passes when every step replays.',
      'Add an expect() where the reporter saw the problem to turn it into a failing test.',
    ];
    if (this.secrets.size) {
      header.push('', 'Set these variables to the values the recorder redacted:');
      for (const s of this.secrets.values()) header.push(`  ${s.name}: ${s.field}`);
    }
    if (this.unlocated)
      header.push(
        '',
        `${this.unlocated} step(s) could not be located and are left as TODO comments.`,
      );
    if (otherTabSteps)
      header.push('', `${otherTabSteps} step(s) in other tabs are not replayed.`);
    if (level === 'L3')
      header.push(
        '',
        'Minimal exports keep only element text. Export at Full or Standard for exact locators.',
      );

    const body: string[] = [];
    if (!/^https?:/.test(start.url))
      body.push(
        `  // TODO: open the page the recording started on (${oneLine(start.url)}).`,
      );
    else
      body.push(
        `  await page.goto(url(${lit(this.relative(stripRedactedQuery(start.url)))}));`,
      );
    for (const step of this.steps) {
      body.push('');
      for (const c of step.comments) body.push(`  // ${c}`);
      if (step.code) body.push(`  ${step.code}`);
    }

    return [
      ...header.map((line) => (line ? `// ${line}` : '//')),
      "import { test, expect } from '@playwright/test';",
      '',
      `const RECORDED_ORIGIN = ${lit(this.origin)};`,
      'const BASE_URL = process.env.REPRO_BASE_URL || RECORDED_ORIGIN;',
      '',
      '/** Resolves a recorded path against BASE_URL; other origins stay as recorded. */',
      'function url(path: string): string {',
      '  return new URL(path, BASE_URL).href;',
      '}',
      '',
      '/** Matches the page by origin and path; query strings may hold redacted values. */',
      'function at(path: string): RegExp {',
      '  const { origin, pathname } = new URL(path, BASE_URL);',
      "  const escaped = (origin + pathname).replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&');",
      '  return new RegExp(`^${escaped}(?:[?#]|$)`);',
      '}',
      '',
      ...(this.secrets.size
        ? [
            '/** A value the recorder redacted, read from the environment. */',
            'function secret(name: string, field: string): string {',
            '  const value = process.env[name];',
            '  if (value === undefined)',
            '    throw new Error(`Set ${name} to the value typed into ${field}; the recorder redacted it.`);',
            '  return value;',
            '}',
            '',
          ]
        : []),
      `test(${lit(oneLine(session.name) || 'Recorded session')}, async ({ page }) => {`,
      ...body,
      '});',
      '',
    ].join('\n');
  }
}

// ---------------------------------------------------------------------------
// Locators
// ---------------------------------------------------------------------------

/**
 * The most readable locator the descriptor supports: test ID, then role and
 * accessible name, then label, then ID, form name, recorded CSS selector and
 * finally visible text.
 */
export function locatorFor(d: ElementDescriptor, inputType?: string): string | null {
  const testId = /^\[data-testid="([^"\\]*)"\]$/.exec(d.selector ?? '')?.[1];
  if (testId !== undefined) return `page.getByTestId(${lit(testId)})`;

  const role =
    d.role ??
    (d.tag === 'input' ? INPUT_ROLES[inputType ?? ''] : IMPLICIT_ROLES[d.tag]);
  // A form control's text is its value, not its name.
  const name = d.ariaLabel ?? (role && NAMED_BY_CONTENT.has(role) ? d.text : undefined);
  if (role && name) return `page.getByRole(${lit(role)}, ${nameOption(name)})`;
  if (d.ariaLabel) return `page.getByLabel(${lit(d.ariaLabel)}, { exact: true })`;

  if (d.selector) return `page.locator(${lit(d.selector)})`;
  if (d.name)
    return `page.locator(${lit(`${d.tag}[name="${d.name.replace(/["\\]/g, '\\$&')}"]`)})`;
  if (d.text)
    return `page.getByText(${lit(d.text)}${d.text.length < TEXT_CAP ? ', { exact: true }' : ''})`;
  return null;
}

/**
 * Readable locators the recording gives to elements with different selectors,
 * such as two "PIN" fields, which a replay could not tell apart.
 */
function ambiguousLocators(events: SessionEvent[]): Set<string> {
  const selectors = new Map<string, Set<string>>();
  for (const e of events) {
    if (e.type !== 'click' && e.type !== 'input' && e.type !== 'key') continue;
    const d = e.payload.descriptor;
    if (!d?.selector) continue;
    const locator = locatorFor(d, e.type === 'input' ? e.payload.inputType : undefined);
    if (!locator || locator.startsWith('page.locator(')) continue;
    const seen = selectors.get(locator) ?? new Set<string>();
    seen.add(d.selector);
    selectors.set(locator, seen);
  }
  return new Set([...selectors].filter(([, seen]) => seen.size > 1).map(([l]) => l));
}

function nameOption(name: string): string {
  // Capture cuts visible text at 80 characters; match a cut name as a prefix.
  return name.length < TEXT_CAP
    ? `{ name: ${lit(name)}, exact: true }`
    : `{ name: ${lit(name)} }`;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function startUrl(
  session: Session,
  events: SessionEvent[],
): { url: string; origin: string } {
  const http = (u: string) => /^https?:/.test(u);
  const url = http(session.initialUrl)
    ? session.initialUrl
    : ((
        events.find((e) => e.type === 'nav' && http(e.payload.url))?.payload as
          | { url: string }
          | undefined
      )?.url ?? session.initialUrl);
  let origin = 'http://localhost';
  try {
    if (http(url)) origin = new URL(url).origin;
  } catch {
    // Keep the localhost default.
  }
  return { url, origin };
}

function clickOptions(modifiers: string[], button?: number): string {
  const parts: string[] = [];
  const mods = modifiers.flatMap((m) => MODIFIER_KEYS[m] ?? []);
  if (mods.length) parts.push(`modifiers: [${mods.map((m) => lit(m)).join(', ')}]`);
  const named = button !== undefined ? MOUSE_BUTTONS[button] : undefined;
  if (named) parts.push(`button: ${lit(named)}`);
  return parts.length ? `{ ${parts.join(', ')} }` : '';
}

/** Recorded chords read `Ctrl+K`; Playwright names the key `Control`. */
function playwrightKey(key: string): string {
  return key
    .split('+')
    .map((part) => (part === 'Ctrl' ? 'Control' : part))
    .join('+');
}

function annotationComments(
  shapes: { text?: string; targetDescriptor?: ElementDescriptor }[],
  clock: string,
): string[] {
  const lines = shapes.flatMap((shape) => {
    const on = shape.targetDescriptor ? ` on ${labelOf(shape.targetDescriptor)}` : '';
    if (shape.text)
      return [`${clock} The reporter annotated${on}: "${oneLine(shape.text)}"`];
    return on ? [`${clock} The reporter marked${on}.`] : [];
  });
  return lines.length ? lines : [`${clock} The reporter marked up a screenshot here.`];
}

/** A short human label for comments and secret names. */
function labelOf(d: ElementDescriptor): string {
  const label = d.ariaLabel || d.text || d.name || d.id || d.selector || d.tag;
  return `${d.tag} "${oneLine(label)}"`;
}

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

/** A query that holds a redacted value cannot be replayed; open the path alone. */
function stripRedactedQuery(url: string): string {
  if (!url.includes(REDACTED) && !url.includes(encodeURIComponent(REDACTED)))
    return url;
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

function envSlug(text: string): string {
  const slug = text
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return slug || 'INPUT';
}

/** Collapses whitespace, including line separators, so text stays inside one `//` comment. */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > COMMENT_CAP ? `${flat.slice(0, COMMENT_CAP)}…` : flat;
}

/** A JavaScript string literal for any text. */
function lit(text: string): string {
  return JSON.stringify(text);
}
