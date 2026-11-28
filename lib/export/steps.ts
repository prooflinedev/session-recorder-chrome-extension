/**
 * Deterministic "steps to reproduce" for a recorded session.
 *
 * The timeline is everything that happened. These steps are the actions a
 * person can follow: pages, clicks, typing, keys, annotations, notes, markers,
 * files and narration. Scrolls, hovers, screenshots and network traffic stay
 * in the timeline. Pure: no chrome, DOM, network, or input mutation.
 */

import type { ElementDescriptor, SessionEvent } from '@/lib/session/types';
import { isDictatedSpeech } from '@/lib/session/events';
import { formatClock } from './clock';

/** A recording longer than this keeps its opening and its ending. */
const MAX_STEPS = 40;
const HEAD_STEPS = 12;
const TAIL_STEPS = 24;

/** Identical clicks this close together are one step (label, then its control). */
const DUPLICATE_CLICK_MS = 500;

const TEXT_CAP = 180;

export interface ReproStep {
  /** Milliseconds from the start of the session. */
  t: number;
  /** One line of plain text. Not escaped for Markdown. */
  action: string;
}

export interface ReproWindow {
  head: ReproStep[];
  /** Steps left out of the middle of a long recording. */
  omitted: number;
  tail: ReproStep[];
}

interface PendingInput {
  key: string;
  t: number;
  action: string;
}

interface PendingVoice {
  t: number;
  parts: string[];
}

/** Keep the start and the end. The bug is usually in the last actions. */
export function windowReproSteps(steps: readonly ReproStep[]): ReproWindow {
  if (steps.length <= MAX_STEPS) return { head: [...steps], omitted: 0, tail: [] };
  return {
    head: steps.slice(0, HEAD_STEPS),
    omitted: steps.length - HEAD_STEPS - TAIL_STEPS,
    tail: steps.slice(steps.length - TAIL_STEPS),
  };
}

/**
 * Followable actions, in time order. An empty result means the recording has
 * no page action to repeat (diagnostics only).
 */
export function buildReproSteps(events: readonly SessionEvent[]): ReproStep[] {
  const ordered = events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => a.event.t - b.event.t || a.index - b.index);

  const steps: ReproStep[] = [];
  let pendingInput: PendingInput | undefined;
  let pendingVoice: PendingVoice | undefined;
  let lastLocation = '';

  const flushInput = (): void => {
    if (!pendingInput) return;
    steps.push({ t: pendingInput.t, action: pendingInput.action });
    pendingInput = undefined;
  };
  const flushVoice = (): void => {
    if (!pendingVoice || pendingVoice.parts.length === 0) {
      pendingVoice = undefined;
      return;
    }
    steps.push({
      t: pendingVoice.t,
      action: `Say: "${clip(pendingVoice.parts.join(' '))}"`,
    });
    pendingVoice = undefined;
  };

  for (const { event } of ordered) {
    if (isSkippable(event)) continue;

    if (event.type === 'input') {
      flushVoice();
      const key = fieldKey(event.payload.descriptor);
      const action = inputAction(event);
      if (pendingInput && pendingInput.key === key) {
        pendingInput = { key, t: event.t, action };
      } else {
        flushInput();
        pendingInput = { key, t: event.t, action };
      }
      continue;
    }

    if (event.type === 'voice-segment') {
      flushInput();
      const text = oneLine(event.payload.transcript ?? '');
      if (!text) continue;
      if (!pendingVoice) pendingVoice = { t: event.t, parts: [] };
      pendingVoice.parts.push(text);
      continue;
    }

    flushInput();
    flushVoice();

    if (event.type === 'nav') {
      const url = oneLine(event.payload.url);
      if (!url || url === lastLocation) continue;
      lastLocation = url;
      const title = oneLine(event.payload.title ?? '');
      steps.push({
        t: event.t,
        action: title && title !== url ? `Open ${url} — ${title}` : `Open ${url}`,
      });
      continue;
    }

    if (event.type === 'spa-route') {
      const url = oneLine(event.payload.url);
      if (!url) continue;
      if (event.payload.method === 'replaceState' && samePath(lastLocation, url)) {
        lastLocation = url;
        continue;
      }
      if (url === lastLocation) continue;
      lastLocation = url;
      steps.push({ t: event.t, action: `Go to ${url}` });
      continue;
    }

    if (event.type === 'click') {
      steps.push({ t: event.t, action: clickAction(event) });
      continue;
    }

    if (event.type === 'key') {
      const where = event.payload.descriptor
        ? ` in ${clickTarget(event.payload.descriptor)}`
        : '';
      steps.push({ t: event.t, action: `Press ${event.payload.key}${where}` });
      continue;
    }

    if (event.type === 'text-select') {
      if (event.payload.cleared) continue;
      const text = oneLine(event.payload.text ?? '');
      if (!text) continue;
      const end = event.payload.truncated ? '…' : '';
      steps.push({ t: event.t, action: `Select "${clip(text)}${end}"` });
      continue;
    }

    if (event.type === 'annotation') {
      for (const shape of event.payload.shapes) {
        const text = oneLine(shape.text ?? '');
        if (!text) continue;
        const target = shape.targetDescriptor
          ? clickTarget(shape.targetDescriptor)
          : '';
        steps.push({
          t: event.t,
          action: target ? `Point at ${target}: ${clip(text)}` : `Note: ${clip(text)}`,
        });
      }
      continue;
    }

    if (event.type === 'marker') {
      const name = oneLine(event.payload.name);
      if (name) steps.push({ t: event.t, action: `Mark "${clip(name)}"` });
      continue;
    }

    if (event.type === 'note') {
      const text = oneLine(event.payload.text);
      if (text) steps.push({ t: event.t, action: `Note: ${clip(text)}` });
      continue;
    }

    if (event.type === 'file-captured' || event.type === 'file-attached') {
      const verb = event.type === 'file-attached' ? 'Attach' : 'Capture file';
      steps.push({
        t: event.t,
        action: `${verb} "${clip(oneLine(event.payload.fileName))}"`,
      });
      continue;
    }

    if (event.type === 'tab-switch') {
      const title = oneLine(event.payload.toTitle ?? '');
      const url = oneLine(event.payload.toUrl ?? '');
      const where = title ? `"${quotes(title)}"` : url || `tab ${event.payload.toTabId}`;
      steps.push({ t: event.t, action: `Switch to ${where}` });
    }
  }

  flushInput();
  flushVoice();
  return collapseDuplicateClicks(steps);
}

/** Markdown section, or `''` when there is nothing to follow. */
export function renderReproSection(events: readonly SessionEvent[]): string {
  const steps = buildReproSteps(events);
  if (steps.length === 0) return '';
  const { head, omitted, tail } = windowReproSteps(steps);
  const lines = ['## Steps to reproduce', ''];
  let n = 1;
  for (const step of head) lines.push(stepLine(n++, step));
  if (omitted > 0) {
    lines.push('');
    lines.push(
      `… ${omitted} ${omitted === 1 ? 'step' : 'steps'} in the middle ${omitted === 1 ? 'is' : 'are'} in the timeline.`,
    );
    lines.push('');
    for (const step of tail) lines.push(stepLine(n++, step));
  }
  return lines.join('\n');
}

/**
 * Neutralize Markdown link, image and HTML syntax in captured text. The
 * report is later parsed as Markdown and opened in a browser.
 */
export function escapeStepText(value: string): string {
  return value
    .replace(/\\/g, '∖')
    .replace(/`/g, 'ˋ')
    .replace(/\[/g, '［')
    .replace(/\]/g, '］')
    .replace(/</g, '‹')
    .replace(/>/g, '›');
}

function stepLine(n: number, step: ReproStep): string {
  return `${n}. [${formatClock(step.t)}] ${escapeStepText(step.action)}`;
}

function isSkippable(event: SessionEvent): boolean {
  if (isDictatedSpeech(event)) return true;
  switch (event.type) {
    case 'scroll':
    case 'hover':
    case 'console':
    case 'error':
    case 'net-request':
    case 'screenshot':
    case 'annotation-start':
    case 'video-segment':
    case 'session-note':
    case 'tab-opened':
    case 'tab-closed':
      return true;
    default:
      return false;
  }
}

function inputAction(event: Extract<SessionEvent, { type: 'input' }>): string {
  const target = inputTarget(event.payload.descriptor);
  const kind = event.payload.inputType;
  if (event.payload.redacted || event.payload.value === '«redacted»') {
    return `Type a value into ${target}`;
  }
  const value = oneLine(event.payload.value);
  if (kind === 'checkbox' || kind === 'radio') {
    const on = value === 'on' || value === 'true';
    return `${on ? 'Turn on' : 'Turn off'} ${target}`;
  }
  if (!value) return `Clear ${target}`;
  if (kind === 'select') return `Choose "${quotes(clip(value))}" for ${target}`;
  return `Type "${quotes(clip(value))}" into ${target}`;
}

function clickAction(event: Extract<SessionEvent, { type: 'click' }>): string {
  const button = event.payload.button;
  const verb = button === 2 ? 'Right-click' : button === 1 ? 'Middle-click' : 'Click';
  const mods = event.payload.modifiers;
  const holding = mods.length > 0 ? ` while holding ${mods.map(titleMod).join('+')}` : '';
  return `${verb} ${clickTarget(event.payload.descriptor)}${holding}`;
}

function clickTarget(d?: ElementDescriptor): string {
  if (!d) return 'the page';
  const label = oneLine(d.text || d.ariaLabel || d.name || '');
  const id = d.id ? `#${d.id}` : '';
  if (label && id) return `"${quotes(label)}" (${id})`;
  if (label) return `"${quotes(label)}"`;
  if (id) return `${d.tag || 'element'}${id}`;
  if (d.selector) return clip(d.selector, 80);
  return d.tag || 'element';
}

function inputTarget(d?: ElementDescriptor): string {
  if (!d) return 'the field';
  const label = oneLine(d.ariaLabel || d.name || '');
  const id = d.id ? `#${d.id}` : '';
  if (label && id) return `"${quotes(label)}" (${id})`;
  if (label) return `"${quotes(label)}"`;
  if (id) return `${d.tag || 'input'}${id}`;
  if (d.selector) return clip(d.selector, 80);
  return d.tag || 'the field';
}

function fieldKey(d?: ElementDescriptor): string {
  if (!d) return '';
  if (d.id) return `id:${d.id}`;
  if (d.selector) return `sel:${d.selector}`;
  if (d.name) return `name:${d.name}`;
  return `tag:${d.tag}`;
}

function collapseDuplicateClicks(steps: ReproStep[]): ReproStep[] {
  const out: ReproStep[] = [];
  for (const step of steps) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.action === step.action &&
      step.action.startsWith('Click ') &&
      step.t - prev.t <= DUPLICATE_CLICK_MS &&
      step.t >= prev.t
    ) {
      continue;
    }
    out.push(step);
  }
  return out;
}

function samePath(previous: string, next: string): boolean {
  if (!previous) return false;
  return pathOf(previous) === pathOf(next);
}

function pathOf(url: string): string {
  try {
    const parsed = new URL(url, 'https://session-recorder.invalid');
    return `${parsed.pathname}${parsed.hash}`;
  } catch {
    return url;
  }
}

function titleMod(mod: string): string {
  if (mod === 'ctrl') return 'Ctrl';
  if (mod === 'alt') return 'Alt';
  if (mod === 'shift') return 'Shift';
  if (mod === 'meta') return 'Meta';
  return mod;
}

function quotes(value: string): string {
  return value.replace(/"/g, "'");
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function clip(value: string, cap = TEXT_CAP): string {
  return value.length > cap ? `${value.slice(0, cap)}…` : value;
}
