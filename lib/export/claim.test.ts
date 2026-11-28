import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '@/lib/session/types';
import {
  leadFailure,
  normalizeExpected,
  renderAgentPacket,
  renderExpectedSection,
  renderHandoff,
} from './claim';

function ev(
  partial: Pick<SessionEvent, 'type' | 't' | 'payload'>,
): SessionEvent {
  return {
    id: `e${partial.t}-${partial.type}`,
    sessionId: 's',
    importance: 1,
    ...partial,
  } as SessionEvent;
}

const click = ev({
  t: 1000,
  type: 'click',
  payload: {
    descriptor: { tag: 'button', id: 'pay', text: 'Pay' },
    modifiers: [],
    button: 0,
  },
});

describe('normalizeExpected', () => {
  it('collapses whitespace and caps the sentence at 500 characters', () => {
    expect(normalizeExpected('  The   total\n should update.  ')).toBe(
      'The total should update.',
    );
    expect(normalizeExpected('a'.repeat(600))).toHaveLength(500);
  });
});

describe('renderExpectedSection', () => {
  it('omits a blank answer', () => {
    expect(renderExpectedSection(undefined)).toBe('');
    expect(renderExpectedSection('   ')).toBe('');
  });

  it('escapes captured text so it cannot become markup', () => {
    const section = renderExpectedSection(
      'See <img src=x> and ](https://evil.example)',
    );
    expect(section.startsWith('## What should have happened\n\n')).toBe(true);
    expect(section).toContain('‹img src=x›');
    expect(section).toContain('］(https://evil.example)');
    expect(section).not.toContain('<img');
    expect(section).not.toContain('](');
  });
});

describe('renderAgentPacket', () => {
  it('says the outcome was not recorded and still lists steps', () => {
    const packet = renderAgentPacket({ events: [click] });
    expect(packet).toContain('What should have happened:\nNot recorded.');
    expect(packet).toContain('Steps to reproduce:');
    expect(packet).toContain('1. [00:01] Click "Pay" (#pay)');
    expect(packet).toContain(
      'Screenshots and the full timeline are in the session report.',
    );
    expect(packet).not.toContain('What happened:');
  });

  it('keeps timestamp brackets and escapes only the captured text', () => {
    const packet = renderAgentPacket({
      expected: 'Show [the total]',
      events: [click],
    });
    expect(packet).toContain('Show ［the total］');
    expect(packet).toContain('[00:01]');
    expect(packet).not.toContain('［00:01］');
  });

  it('prefers a linked server failure over an earlier image miss and a telemetry error', () => {
    const events = [
      click,
      ev({
        t: 2000,
        type: 'net-request',
        payload: {
          requestId: 'img',
          method: 'GET',
          url: 'https://shop.example/favicon.ico',
          resourceType: 'image',
          status: 404,
          mime: 'image/png',
          requestHeaders: [],
          responseHeaders: [],
        },
      }),
      ev({
        t: 3000,
        type: 'net-request',
        payload: {
          requestId: 'telemetry',
          method: 'POST',
          url: 'https://www.google-analytics.com/g/collect',
          status: 500,
          requestHeaders: [],
          responseHeaders: [],
        },
      }),
      ev({
        t: 4000,
        type: 'net-request',
        payload: {
          requestId: 'other',
          method: 'GET',
          url: 'https://shop.example/api/other',
          status: 400,
          requestHeaders: [],
          responseHeaders: [],
          responseBody: { present: true, text: 'secret-body-token', mime: 'application/json' },
        },
      }),
      ev({
        t: 5000,
        type: 'net-request',
        payload: {
          requestId: 'checkout',
          method: 'POST',
          url: 'https://shop.example/api/checkout?coupon=SAVE10',
          status: 500,
          requestHeaders: [],
          responseHeaders: [],
          responseBody: { present: true, text: 'secret-body-token', mime: 'application/json' },
        },
      }),
      ev({
        t: 5100,
        type: 'error',
        payload: {
          message: 'Cannot read <total>',
          origin: 'exception',
          linkedRequestId: 'checkout',
        },
      }),
    ];
    const failure = leadFailure(events);
    expect(failure).toBe('[00:05] 500 POST /api/checkout?coupon=SAVE10 — Cannot read ‹total›');
    const packet = renderAgentPacket({
      expected: 'The discount should appear on the total.',
      events,
    });
    expect(packet).toContain('The discount should appear on the total.');
    expect(packet).toContain(`What happened:\n${failure}`);
    expect(packet).not.toContain('favicon');
    expect(packet).not.toContain('google-analytics');
    expect(packet).not.toContain('/api/other');
    expect(packet).not.toContain('secret-body-token');
  });

  it('falls back to the error message when no request failed', () => {
    const failure = leadFailure([
      ev({
        t: 2000,
        type: 'error',
        payload: { message: 'Cannot read properties of undefined', origin: 'exception' },
      }),
    ]);
    expect(failure).toBe('[00:02] Cannot read properties of undefined');
  });

  it('falls back to a console error when nothing else failed', () => {
    const failure = leadFailure([
      ev({
        t: 2000,
        type: 'console',
        payload: { level: 'error', text: 'script failed' },
      }),
    ]);
    expect(failure).toBe('[00:02] script failed');
  });

  it('skips telemetry and uses the error when that is the only failure', () => {
    const failure = leadFailure([
      ev({
        t: 1000,
        type: 'net-request',
        payload: {
          requestId: 'telemetry',
          method: 'POST',
          url: 'https://www.google-analytics.com/g/collect',
          status: 500,
          requestHeaders: [],
          responseHeaders: [],
        },
      }),
      ev({
        t: 1500,
        type: 'error',
        payload: { message: 'boom', origin: 'exception' },
      }),
    ]);
    expect(failure).toBe('[00:01] boom');
  });
});

describe('renderHandoff', () => {
  it('puts the expected sentence ahead of the steps', () => {
    const handoff = renderHandoff('The discount should appear on the total.', [click]);
    expect(handoff.indexOf('## What should have happened')).toBe(0);
    expect(handoff.indexOf('## What should have happened')).toBeLessThan(
      handoff.indexOf('## Steps to reproduce'),
    );
  });
});
