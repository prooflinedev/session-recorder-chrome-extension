import { formatClock } from '@/lib/export/markdown';
import { isTelemetry, normalizePath } from '@/lib/export/trimmer';
import type { ElementDescriptor, Session, SessionEvent } from '@/lib/session/types';
import type { IssueDraft } from './summary';

const STEP_LIMIT = 20;
const ERROR_LIMIT = 3;
const FIELD_TAGS = new Set(['input', 'textarea', 'select']);
const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox']);
/** Query and fragment after a token containing a slash, such as a URL or path. */
const URL_QUERY = /([^\s"'<>`]*\/[^\s?#"'<>`]*)[?#][^\s"'<>`]*/g;

/**
 * The issue draft used when no model summary replaces it: the reporter's comments,
 * then reproduction steps and the first errors. Like the summary prompt, it leaves
 * out typed values, URL queries and fragments, request bodies and stack traces.
 */
export function recordedDraft(session: Session, events: SessionEvent[]): IssueDraft {
  const timeline = [...events].sort((a, b) => a.t - b.t);
  const steps = reproductionSteps(session.initialUrl, timeline);
  const errors = observedErrors(timeline, session.settings.filterTelemetry !== false);
  const body = [
    timeline.flatMap(reporterComments).join('\n'),
    section('Steps to reproduce', steps, STEP_LIMIT, (step, i) => `${i + 1}. ${step}`),
    section('Observed errors', errors, ERROR_LIMIT, (error) => `- ${error}`),
  ]
    .filter(Boolean)
    .join('\n\n');
  return { title: session.name, body: body || 'No steps were recorded.' };
}

function section(
  heading: string,
  items: string[],
  limit: number,
  line: (item: string, index: number) => string,
): string {
  if (!items.length) return '';
  const rest = items.length - limit;
  return [
    `### ${heading}`,
    '',
    ...items.slice(0, limit).map(line),
    ...(rest > 0 ? ['', `_${rest} more in the full report._`] : []),
  ].join('\n');
}

function reporterComments(event: SessionEvent): string[] {
  const comment = (text: string, target?: ElementDescriptor) => {
    const line = text.replace(/\s+/g, ' ').trim();
    if (!line) return [];
    const on = target ? ` (on ${code(elementLabel(target))})` : '';
    return [`- ${code(formatClock(event.t))} ${line}${on}`];
  };
  if (event.type === 'annotation')
    return event.payload.shapes.flatMap((s) =>
      comment(s.text ?? '', s.targetDescriptor),
    );
  if (event.type === 'marker') return comment(event.payload.name);
  if (event.type === 'note') return comment(event.payload.text);
  return [];
}

interface Step {
  text: string;
  count: number;
  /** Set on a click into a field; typing into that field replaces the step. */
  field?: string;
}

function reproductionSteps(initialUrl: string, timeline: SessionEvent[]): string[] {
  const steps: Step[] = [];
  let page: string | undefined;
  const repeat = (text: string, field?: string) => {
    const last = steps.at(-1);
    if (last?.text === text) last.count++;
    else steps.push({ text, count: 1, field });
  };
  const visit = (url: string | undefined, verb = steps.length ? 'Go to' : 'Open') => {
    const target = pageUrl(url);
    if (!target || target === page) return;
    page = target;
    steps.push({ text: `${verb} ${code(target)}`, count: 1 });
  };
  visit(initialUrl);
  for (const event of timeline) {
    if (event.type === 'nav') {
      if (event.payload.transitionType === 'reload') repeat('Reload the page');
      else visit(event.payload.url);
    } else if (event.type === 'spa-route') {
      visit(event.payload.url);
    } else if (event.type === 'tab-switch') {
      visit(event.payload.toUrl, 'Switch to');
    } else if (event.type === 'click') {
      const d = event.payload.descriptor;
      repeat(`Click ${code(elementLabel(d))}`, isField(d) ? fieldKey(d) : undefined);
    } else if (event.type === 'input') {
      const { descriptor: d, inputType } = event.payload;
      // The click on a checkbox or radio button is already the step.
      if (inputType === 'checkbox' || inputType === 'radio') continue;
      const verb = inputType?.startsWith('select')
        ? 'Choose an option in'
        : inputType === 'file'
          ? 'Choose a file in'
          : 'Type in';
      const text = `${verb} ${code(fieldLabel(d))}`;
      if (steps.at(-1)?.field === fieldKey(d)) steps.pop();
      if (steps.at(-1)?.text !== text) steps.push({ text, count: 1 });
    } else if (event.type === 'key' && !/^(Shift\+)?Tab$/.test(event.payload.key)) {
      const d = event.payload.descriptor;
      const where = d && isField(d) ? ` in ${code(fieldLabel(d))}` : '';
      repeat(`Press ${code(event.payload.key)}${where}`);
    }
  }
  return steps.map(({ text, count }) => (count > 1 ? `${text} (×${count})` : text));
}

function observedErrors(timeline: SessionEvent[], skipTelemetry: boolean): string[] {
  const counts = new Map<string, number>();
  for (const event of timeline) {
    const error = errorLine(event, skipTelemetry);
    if (error) counts.set(error.text, (counts.get(error.text) ?? 0) + error.count);
  }
  return [...counts].map(([text, count]) => (count > 1 ? `${text} (×${count})` : text));
}

function errorLine(
  event: SessionEvent,
  skipTelemetry: boolean,
): { text: string; count: number } | undefined {
  if (event.type === 'net-request') {
    const p = event.payload;
    const url = pageUrl(p.url);
    if (!url || !(p.failed || (p.status ?? 0) >= 400)) return undefined;
    // Navigating away routinely cancels requests in flight.
    if (p.failureReason === 'net::ERR_ABORTED' || (skipTelemetry && isTelemetry(p)))
      return undefined;
    const outcome = p.failed
      ? `failed${p.failureReason ? ` (${code(p.failureReason)})` : ''}`
      : `returned ${p.status}`;
    return { text: `${code(`${p.method} ${url}`)} ${outcome}`, count: 1 };
  }
  if (event.type === 'error') {
    const p = event.payload;
    // Chrome logs every failed resource load; the request itself is listed.
    if (p.origin === 'log' && p.message.startsWith('Failed to load resource'))
      return undefined;
    const kind = p.origin === 'exception' ? 'Uncaught exception' : 'Error';
    return messageError(kind, p.message, p.repeat);
  }
  if (event.type === 'console' && event.payload.level === 'error')
    return messageError('Console error', event.payload.text, event.payload.repeat);
  return undefined;
}

/** First line only (no stack trace), with URL queries and fragments removed. */
function messageError(kind: string, message: string, count = 1) {
  const first = message.split('\n').find((line) => line.trim()) ?? '';
  const line = clip(first.replace(URL_QUERY, '$1'), 160);
  return line ? { text: `${kind}: ${code(line)}`, count } : undefined;
}

/** Origin and path only, with ID-like path segments replaced. */
function pageUrl(url: string | undefined): string | undefined {
  try {
    const parsed = new URL(url ?? '');
    if (!/^(https?|wss?):$/.test(parsed.protocol)) return undefined;
    return `${parsed.origin}${normalizePath(parsed.href)}`;
  } catch {
    return undefined;
  }
}

function isField(d: ElementDescriptor): boolean {
  return FIELD_TAGS.has(d.tag) || FIELD_ROLES.has(d.role ?? '');
}

/** A field's descriptor text is its value, so fields are named by their attributes. */
function fieldLabel(d: ElementDescriptor): string {
  return clip(d.ariaLabel || d.name || d.selector || d.tag);
}

function fieldKey(d: ElementDescriptor): string {
  return d.selector ?? fieldLabel(d);
}

function elementLabel(d: ElementDescriptor): string {
  if (isField(d)) return fieldLabel(d);
  return clip(d.text || d.ariaLabel || d.name || d.selector || d.tag);
}

function clip(text: string, limit = 60): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

/** Page text goes in a code span so GitHub never renders mentions, links or markup. */
function code(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}
