import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '@/lib/session/types';
import {
  buildReproSteps,
  escapeStepText,
  renderReproSection,
} from './steps';

function ev(
  partial: Pick<SessionEvent, 'type' | 't' | 'payload'> & { tabId?: number },
): SessionEvent {
  return {
    id: `e${partial.t}`,
    sessionId: 's',
    importance: 1,
    ...partial,
  } as SessionEvent;
}

describe('buildReproSteps', () => {
  it('keeps actions a person can follow and drops diagnostics', () => {
    const steps = buildReproSteps([
      ev({ t: 0, type: 'nav', payload: { url: 'https://shop.example/cart', title: 'Cart' } }),
      ev({ t: 400, type: 'scroll', payload: { from: { x: 0, y: 0 }, to: { x: 0, y: 400 }, container: 'window' } }),
      ev({
        t: 1000,
        type: 'click',
        payload: { descriptor: { tag: 'button', id: 'pay', text: 'Pay' }, modifiers: [], button: 0 },
      }),
      ev({
        t: 1500,
        type: 'net-request',
        payload: {
          requestId: 'r',
          method: 'POST',
          url: 'https://shop.example/api',
          status: 500,
          requestHeaders: [],
          responseHeaders: [],
        },
      }),
      ev({ t: 1600, type: 'error', payload: { message: 'boom', origin: 'exception' } }),
      ev({ t: 1700, type: 'console', payload: { level: 'error', text: 'boom' } }),
    ]);
    expect(steps.map((step) => step.action)).toEqual([
      'Open https://shop.example/cart — Cart',
      'Click "Pay" (#pay)',
    ]);
  });

  it('collapses typing in one field to the final value and never prints a redacted value', () => {
    const steps = buildReproSteps([
      ev({
        t: 100,
        type: 'input',
        payload: { descriptor: { tag: 'input', id: 'coupon' }, value: 'S', redacted: false },
      }),
      ev({
        t: 200,
        type: 'input',
        payload: { descriptor: { tag: 'input', id: 'coupon' }, value: 'SAVE', redacted: false },
      }),
      ev({
        t: 300,
        type: 'input',
        payload: {
          descriptor: { tag: 'input', id: 'password', ariaLabel: 'Password' },
          value: 'hunter2',
          redacted: true,
          inputType: 'password',
        },
      }),
    ]);
    expect(steps.map((step) => step.action)).toEqual([
      'Type "SAVE" into input#coupon',
      'Type a value into "Password" (#password)',
    ]);
    expect(JSON.stringify(steps)).not.toContain('hunter2');
    expect(steps[1]!.t).toBe(300);
  });

  it('collapses a label click and the control click that share a moment', () => {
    const click = {
      descriptor: { tag: 'button', id: 'save', text: 'Save' },
      modifiers: [] as string[],
    };
    const steps = buildReproSteps([
      ev({ t: 1000, type: 'click', payload: click }),
      ev({ t: 1100, type: 'click', payload: click }),
      ev({ t: 2000, type: 'click', payload: click }),
    ]);
    expect(steps).toHaveLength(2);
    expect(steps[0]!.t).toBe(1000);
    expect(steps[1]!.t).toBe(2000);
  });

  it('skips query-only address updates and keeps a real route change', () => {
    const steps = buildReproSteps([
      ev({ t: 0, type: 'nav', payload: { url: 'https://shop.example/items' } }),
      ev({
        t: 500,
        type: 'spa-route',
        payload: { url: 'https://shop.example/items?page=2', method: 'replaceState' },
      }),
      ev({
        t: 900,
        type: 'spa-route',
        payload: { url: 'https://shop.example/items/9', method: 'pushState' },
      }),
    ]);
    expect(steps.map((step) => step.action)).toEqual([
      'Open https://shop.example/items',
      'Go to https://shop.example/items/9',
    ]);
  });

  it('includes the reporter’s own words and skips dictated speech already saved as a comment', () => {
    const steps = buildReproSteps([
      ev({
        t: 1000,
        type: 'annotation',
        payload: {
          shapes: [
            { tool: 'arrow', color: '#000', strokeWidth: 2 },
            {
              tool: 'text',
              color: '#000',
              strokeWidth: 1,
              text: 'Total never updates',
              targetDescriptor: { tag: 'button', text: 'Apply' },
            },
          ],
          viewport: { w: 800, h: 600 },
        },
      }),
      ev({ t: 1200, type: 'marker', payload: { name: 'BUG HERE' } }),
      ev({ t: 1400, type: 'note', payload: { text: 'Expected the discount\nto show' } }),
      ev({
        t: 1600,
        type: 'voice-segment',
        payload: { tStart: 1500, tEnd: 1700, transcript: 'the coupon field stays empty', dictation: true },
      }),
      ev({
        t: 1800,
        type: 'voice-segment',
        payload: { tStart: 1800, tEnd: 2000, transcript: 'then the total is wrong' },
      }),
    ]);
    expect(steps.map((step) => step.action)).toEqual([
      'Point at "Apply": Total never updates',
      'Mark "BUG HERE"',
      'Note: Expected the discount to show',
      'Say: "then the total is wrong"',
    ]);
  });

  it('orders events by time and describes keys, files and checkboxes', () => {
    const steps = buildReproSteps([
      ev({
        t: 800,
        type: 'key',
        payload: { key: 'Enter', modifiers: [], descriptor: { tag: 'input', ariaLabel: 'Search' } },
      }),
      ev({
        t: 200,
        type: 'input',
        payload: {
          descriptor: { tag: 'input', id: 'remember', ariaLabel: 'Remember me' },
          value: 'on',
          redacted: false,
          inputType: 'checkbox',
        },
      }),
      ev({
        t: 400,
        type: 'file-attached',
        payload: { fileName: 'orders.csv', mime: 'text/csv', size: 12 },
      }),
    ]);
    expect(steps.map((step) => step.action)).toEqual([
      'Turn on "Remember me" (#remember)',
      'Attach "orders.csv"',
      'Press Enter in "Search"',
    ]);
  });

  it('returns nothing when the recording is only diagnostics', () => {
    expect(
      renderReproSection([
        ev({ t: 1, type: 'console', payload: { level: 'error', text: 'nope' } }),
      ]),
    ).toBe('');
  });
});

describe('renderReproSection', () => {
  it('numbers steps and escapes captured text that would become markup', () => {
    const md = renderReproSection([
      ev({
        t: 4000,
        type: 'click',
        payload: {
          descriptor: { tag: 'button', text: '[Pay](https://evil.test)<img src=x>' },
          modifiers: ['shift'],
        },
      }),
    ]);
    expect(md.startsWith('## Steps to reproduce')).toBe(true);
    expect(md).toContain('1. [00:04] Click "［Pay］(https://evil.test)‹img src=x›" while holding Shift');
    expect(md).not.toContain('](https://evil.test)');
    expect(md).not.toContain('<img');
  });

  it('keeps the opening and the ending of a long recording', () => {
    const events = Array.from({ length: 50 }, (_, i) =>
      ev({
        t: i * 1000,
        type: 'click',
        payload: { descriptor: { tag: 'button', text: `Step ${i}` }, modifiers: [] },
      }),
    );
    const md = renderReproSection(events);
    expect(md).toContain('1. [00:00] Click "Step 0"');
    expect(md).toContain('12. [00:11] Click "Step 11"');
    expect(md).toContain('… 14 steps in the middle are in the timeline.');
    expect(md).toContain('13. [00:26] Click "Step 26"');
    expect(md).toContain('36. [00:49] Click "Step 49"');
    expect(md).not.toContain('Click "Step 12"');
    expect(md).not.toContain('Click "Step 25"');
  });
});

describe('escapeStepText', () => {
  it('neutralizes backticks and angle brackets', () => {
    expect(escapeStepText('a`b<c>')).toBe('aˋb‹c›');
  });
});
