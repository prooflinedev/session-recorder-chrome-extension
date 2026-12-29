import { describe, it, expect } from 'vitest';
import { buildAnchorMap, briefEventLabel } from './anchor';
import type { SessionEvent } from '@/lib/session/types';

function ev(partial: Partial<SessionEvent> & { type: SessionEvent['type']; t: number }): SessionEvent {
  return { id: `e${partial.t}`, sessionId: 's', importance: 0, ...partial } as SessionEvent;
}

describe('anchor', () => {
  it('anchors a voice segment to the click it overlaps', () => {
    const events: SessionEvent[] = [
      ev({ type: 'click', t: 5000, payload: { descriptor: { tag: 'button', text: 'Checkout' }, modifiers: [] } } as any),
      ev({ type: 'voice-segment', t: 5200, payload: { tStart: 5200, tEnd: 8000, transcript: 'this button is broken' } } as any),
    ];
    const map = buildAnchorMap(events);
    expect(map.get('e5200')).toBe('clicking "Checkout"');
  });

  it('prefers an error over a nearby click', () => {
    const events: SessionEvent[] = [
      ev({ type: 'click', t: 4000, payload: { descriptor: { tag: 'button', text: 'Save' }, modifiers: [] } } as any),
      ev({ type: 'error', t: 4300, payload: { origin: 'exception', message: 'TypeError: x is undefined' } } as any),
      ev({ type: 'voice-segment', t: 4100, payload: { tStart: 4100, tEnd: 6000, transcript: 'see the crash' } } as any),
    ];
    expect(buildAnchorMap(events).get('e4100')).toContain('error fired');
  });

  it('returns no anchor when nothing relevant is near', () => {
    const events: SessionEvent[] = [
      ev({ type: 'voice-segment', t: 1000, payload: { tStart: 1000, tEnd: 2000, transcript: 'hello' } } as any),
    ];
    expect(buildAnchorMap(events).size).toBe(0);
  });

  it('describes a checkbox change by its label and new state, not as typing', () => {
    const box = (checked: boolean) =>
      ev({
        type: 'input',
        t: 0,
        payload: {
          descriptor: { tag: 'input', name: 'remember', text: 'Remember me' },
          value: 'on',
          redacted: false,
          inputType: 'checkbox',
          checked,
        },
      } as any);
    expect(briefEventLabel(box(true))).toBe('checking "Remember me"');
    expect(briefEventLabel(box(false))).toBe('unchecking "Remember me"');
  });

  it('names the click that toggled a box by the change it made', () => {
    const remember = { tag: 'input', id: 'remember', selector: '#remember', text: 'Remember me' };
    const events: SessionEvent[] = [
      ev({ type: 'click', t: 5000, payload: { descriptor: remember, modifiers: [] } } as any),
      ev({ type: 'voice-segment', t: 5100, payload: { tStart: 5100, tEnd: 7000, transcript: 'turning this off' } } as any),
      // The change is recorded when the input debounce flushes, after the click.
      ev({ type: 'input', t: 5800, payload: { descriptor: remember, value: 'on', redacted: false, inputType: 'checkbox', checked: false } } as any),
    ];
    expect(buildAnchorMap(events).get('e5100')).toBe('unchecking "Remember me"');
  });

  it('names a label click by the click the browser forwards to its box', () => {
    const remember = { tag: 'input', id: 'remember', selector: '#remember', text: 'Remember me' };
    const events: SessionEvent[] = [
      ev({ type: 'click', t: 5000, payload: { descriptor: { tag: 'label', selector: 'form > label', text: 'Remember me' }, modifiers: [] } } as any),
      ev({ type: 'click', t: 5001, payload: { descriptor: remember, modifiers: [] } } as any),
      ev({ type: 'voice-segment', t: 5100, payload: { tStart: 5100, tEnd: 7000, transcript: 'ticking this' } } as any),
      ev({ type: 'input', t: 5800, payload: { descriptor: remember, value: 'on', redacted: false, inputType: 'checkbox', checked: true } } as any),
    ];
    expect(buildAnchorMap(events).get('e5100')).toBe('checking "Remember me"');
  });

  it('does not relabel a different control that shares the box label text', () => {
    const box = { tag: 'input', selector: '#notify-email', text: 'Email' };
    const events: SessionEvent[] = [
      ev({ type: 'click', t: 700, payload: { descriptor: box, modifiers: [] } } as any),
      // Clicking the "Email" tab flushes the box's pending change at the tab click's time.
      ev({ type: 'input', t: 1000, payload: { descriptor: box, value: 'on', redacted: false, inputType: 'checkbox', checked: true } } as any),
      ev({ type: 'click', t: 1000, payload: { descriptor: { tag: 'button', selector: '#tab-email', text: 'Email' }, modifiers: [] } } as any),
      ev({ type: 'voice-segment', t: 1000, payload: { tStart: 1000, tEnd: 2000, transcript: 'opening the tab' } } as any),
    ];
    expect(buildAnchorMap(events).get('e1000')).toBe('clicking "Email"');
  });

  it('keeps a later, unrelated click ahead of an earlier checkbox change', () => {
    const remember = { tag: 'input', id: 'remember', selector: '#remember', text: 'Remember me' };
    const events: SessionEvent[] = [
      ev({ type: 'click', t: 1000, payload: { descriptor: remember, modifiers: [] } } as any),
      ev({ type: 'input', t: 1500, payload: { descriptor: remember, value: 'on', redacted: false, inputType: 'checkbox', checked: true } } as any),
      ev({ type: 'click', t: 2900, payload: { descriptor: { tag: 'button', selector: '#submit', text: 'Submit' }, modifiers: [] } } as any),
      ev({ type: 'voice-segment', t: 3000, payload: { tStart: 3000, tEnd: 4000, transcript: 'and now it fails' } } as any),
    ];
    expect(buildAnchorMap(events).get('e3000')).toBe('clicking "Submit"');
  });

  it('keeps the click that flushed a checkbox change ahead of that change', () => {
    const remember = { tag: 'input', id: 'remember', selector: '#remember', text: 'Remember me' };
    const events: SessionEvent[] = [
      ev({ type: 'click', t: 1000, payload: { descriptor: remember, modifiers: [] } } as any),
      // Clicking Submit flushes the pending change first: same timestamp, earlier position.
      ev({ type: 'input', t: 1700, payload: { descriptor: remember, value: 'on', redacted: false, inputType: 'checkbox', checked: true } } as any),
      ev({ type: 'click', t: 1700, payload: { descriptor: { tag: 'button', selector: '#submit', text: 'Submit' }, modifiers: [] } } as any),
      ev({ type: 'voice-segment', t: 1700, payload: { tStart: 1700, tEnd: 3000, transcript: 'submitting' } } as any),
    ];
    expect(buildAnchorMap(events).get('e1700')).toBe('clicking "Submit"');
  });

  it('names a quick second click by its own change, not the one it flushed', () => {
    const remember = { tag: 'input', id: 'remember', selector: '#remember', text: 'Remember me' };
    const box = (t: number, checked: boolean): SessionEvent =>
      ev({ type: 'input', t, payload: { descriptor: remember, value: 'on', redacted: false, inputType: 'checkbox', checked } } as any);
    const events: SessionEvent[] = [
      ev({ type: 'click', t: 1000, payload: { descriptor: remember, modifiers: [] } } as any),
      // The second click flushes the first change in its own millisecond; the
      // store does not keep a stable order for events that share one.
      box(1500, true),
      ev({ type: 'click', t: 1500, payload: { descriptor: remember, modifiers: [] } } as any),
      box(2300, false),
      ev({ type: 'voice-segment', t: 1500, payload: { tStart: 1500, tEnd: 2500, transcript: 'clearing it again' } } as any),
    ];
    expect(buildAnchorMap(events).get('e1500')).toBe('unchecking "Remember me"');
  });

  it('does not hand the change of a sibling radio to a click on another radio', () => {
    // Radios without ids share a class-based selector; only their labels differ.
    const standard = { tag: 'input', selector: 'input.plan', text: 'Standard' };
    const express = { tag: 'input', selector: 'input.plan', text: 'Express' };
    const events: SessionEvent[] = [
      // Clicking the radio that is already selected changes nothing.
      ev({ type: 'click', t: 1000, payload: { descriptor: standard, modifiers: [] } } as any),
      ev({ type: 'voice-segment', t: 1000, payload: { tStart: 1000, tEnd: 1100, transcript: 'keeping standard' } } as any),
      ev({ type: 'click', t: 1200, payload: { descriptor: express, modifiers: [] } } as any),
      ev({ type: 'input', t: 1900, payload: { descriptor: express, value: 'express', redacted: false, inputType: 'radio', checked: true } } as any),
    ];
    expect(buildAnchorMap(events).get('e1000')).toBe('clicking "Standard"');
  });

  it('still prefers an error over a checkbox change', () => {
    const events: SessionEvent[] = [
      ev({ type: 'input', t: 4000, payload: { descriptor: { tag: 'input', text: 'Remember me' }, value: 'on', redacted: false, inputType: 'checkbox', checked: true } } as any),
      ev({ type: 'error', t: 4300, payload: { origin: 'exception', message: 'TypeError: x is undefined' } } as any),
      ev({ type: 'voice-segment', t: 4100, payload: { tStart: 4100, tEnd: 6000, transcript: 'see the crash' } } as any),
    ];
    expect(buildAnchorMap(events).get('e4100')).toContain('error fired');
  });

  it('keeps both status and failure in a WebSocket narration label', () => {
    const label = briefEventLabel(ev({
      type: 'net-request',
      t: 0,
      payload: {
        requestId: 'ws', method: 'GET', url: 'wss://example.com/chat',
        requestHeaders: [], responseHeaders: [], websocket: true, status: 101, failed: true,
      },
    }));
    expect(label).toContain('101 FAILED');
  });

  it('describes nav and mutating/failed requests', () => {
    expect(briefEventLabel(ev({ type: 'nav', t: 0, payload: { url: 'https://a.com/dashboard' } } as any))).toBe('on /dashboard');
    expect(briefEventLabel(ev({ type: 'net-request', t: 0, payload: { requestId: '1', method: 'POST', url: 'https://a.com/api/pay', status: 500, requestHeaders: [], responseHeaders: [] } } as any))).toContain('500 POST /api/pay');
  });
});
