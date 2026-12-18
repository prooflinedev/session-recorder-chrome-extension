/**
 * The claim a recording is missing on its own: what should have happened,
 * plus a short packet a coding agent can take from the clipboard.
 *
 * Pure. No chrome, DOM, or network. Captured text is escaped the same way as
 * the reproduction steps, because the packet is pasted into Markdown.
 */

import type { SessionEvent } from '@/lib/session/types';
import { isDictatedSpeech } from '@/lib/session/events';
import { formatClock } from './clock';
import {
  buildReproSteps,
  escapeStepText,
  renderReproSection,
  windowReproSteps,
} from './steps';
import { isStaticAsset, isTelemetry } from './trimmer';

export const EXPECTED_LIMIT = 500;

const FAILURE_TEXT_CAP = 180;

/** Collapse whitespace and cap the sentence the reporter types. */
export function normalizeExpected(value: string): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length > EXPECTED_LIMIT
    ? collapsed.slice(0, EXPECTED_LIMIT)
    : collapsed;
}

/** Markdown section, or `''` when the reporter has not answered yet. */
export function renderExpectedSection(expected: string | undefined): string {
  const text = normalizeExpected(expected ?? '');
  if (!text) return '';
  return `## What should have happened\n\n${escapeStepText(text)}`;
}

/** Expected outcome, then the steps. Either part is omitted when empty. */
export function renderHandoff(
  expected: string | undefined,
  events: readonly SessionEvent[],
): string {
  return [renderExpectedSection(expected), renderReproSection(events)]
    .filter((part) => part.length > 0)
    .join('\n\n');
}

/**
 * Plain-text packet for a coding agent. The expected sentence is "Not recorded."
 * when the reporter left it blank, so the agent does not invent one. Timestamps
 * stay in square brackets; only captured text is escaped.
 */
export function renderAgentPacket(input: {
  expected?: string;
  events: readonly SessionEvent[];
}): string {
  const events = input.events.filter((event) => !isDictatedSpeech(event));
  const expected = normalizeExpected(input.expected ?? '');
  const lines = [
    'What should have happened:',
    expected ? escapeStepText(expected) : 'Not recorded.',
    '',
    'Steps to reproduce:',
  ];
  const steps = buildReproSteps(events);
  if (steps.length === 0) {
    lines.push('No followable steps were recorded.');
  } else {
    const { head, omitted, tail } = windowReproSteps(steps);
    let n = 1;
    for (const step of head) lines.push(packetStep(n++, step.t, step.action));
    if (omitted > 0) {
      lines.push('');
      lines.push(
        `… ${omitted} ${omitted === 1 ? 'step' : 'steps'} in the middle ${omitted === 1 ? 'is' : 'are'} in the timeline.`,
      );
      lines.push('');
      for (const step of tail) lines.push(packetStep(n++, step.t, step.action));
    }
  }
  const failure = leadFailure(events);
  if (failure) {
    lines.push('');
    lines.push('What happened:');
    lines.push(failure);
  }
  lines.push('');
  lines.push('Screenshots and the full timeline are in the session report.');
  return lines.join('\n');
}

function packetStep(n: number, t: number, action: string): string {
  return `${n}. [${formatClock(t)}] ${escapeStepText(action)}`;
}

/** The first real failure: a linked failing request, else any failing request, else an error. */
export function leadFailure(events: readonly SessionEvent[]): string | undefined {
  const requests = events.filter(
    (event): event is Extract<SessionEvent, { type: 'net-request' }> =>
      event.type === 'net-request',
  );
  const errors = events.filter(
    (event): event is Extract<SessionEvent, { type: 'error' }> => event.type === 'error',
  );
  const usable = (
    event: Extract<SessionEvent, { type: 'net-request' }>,
  ): boolean =>
    isProblem(event) &&
    !isStaticAsset(event.payload) &&
    !isTelemetry(event.payload);
  const linkedIds = new Set(
    errors
      .map((event) => event.payload.linkedRequestId)
      .filter((id): id is string => !!id),
  );
  const request =
    requests.find(
      (event) => linkedIds.has(event.payload.requestId) && usable(event),
    ) ?? requests.find(usable);
  if (request) return requestLine(request, errors);
  const error = errors[0];
  if (error) return `${clock(error.t)} ${clip(oneLine(error.payload.message))}`;
  const logged = events.find(
    (event): event is Extract<SessionEvent, { type: 'console' }> =>
      event.type === 'console' && event.payload.level === 'error',
  );
  if (logged) return `${clock(logged.t)} ${clip(oneLine(logged.payload.text))}`;
  return undefined;
}

function requestLine(
  event: Extract<SessionEvent, { type: 'net-request' }>,
  errors: Extract<SessionEvent, { type: 'error' }>[],
): string {
  const payload = event.payload;
  const status = payload.failed ? 'FAILED' : String(payload.status ?? '—');
  const line = `${clock(event.t)} ${status} ${payload.method} ${escapeStepText(urlPath(payload.url))}`;
  const linked = errors.find(
    (error) => error.payload.linkedRequestId === payload.requestId,
  );
  const message = oneLine(linked?.payload.message ?? '');
  if (!message) return line;
  return `${line} — ${escapeStepText(clip(message))}`;
}

function isProblem(
  event: Extract<SessionEvent, { type: 'net-request' }>,
): boolean {
  return event.payload.failed === true || (event.payload.status ?? 0) >= 400;
}

function urlPath(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function clock(t: number): string {
  return `[${formatClock(t)}]`;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function clip(value: string): string {
  return value.length > FAILURE_TEXT_CAP
    ? `${value.slice(0, FAILURE_TEXT_CAP)}…`
    : value;
}
