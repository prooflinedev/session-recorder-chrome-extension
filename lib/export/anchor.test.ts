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

  it('anchors narration to a checkbox change rather than the click that made it', () => {
    const remember = { tag: 'input', id: 'remember', text: 'Remember me' };
    const events: SessionEvent[] = [
      ev({ type: 'click', t: 5000, payload: { descriptor: remember, modifiers: [] } } as any),
      ev({ type: 'voice-segment', t: 5100, payload: { tStart: 5100, tEnd: 7000, transcript: 'turning this off' } } as any),
      // The change is recorded when the input debounce flushes, after the click.
      ev({ type: 'input', t: 5800, payload: { descriptor: remember, value: 'on', redacted: false, inputType: 'checkbox', checked: false } } as any),
    ];
    expect(buildAnchorMap(events).get('e5100')).toBe('unchecking "Remember me"');
  });

  it('names a label click by the change it made to its box', () => {
    const events: SessionEvent[] = [
      // Clicking the label text: the click lands on the <label>, the change on the box.
      ev({ type: 'click', t: 5000, payload: { descriptor: { tag: 'label', text: 'Remember me' }, modifiers: [] } } as any),
      ev({ type: 'voice-segment', t: 5100, payload: { tStart: 5100, tEnd: 7000, transcript: 'ticking this' } } as any),
      ev({ type: 'input', t: 5800, payload: { descriptor: { tag: 'input', id: 'remember', text: 'Remember me' }, value: 'on', redacted: false, inputType: 'checkbox', checked: true } } as any),
    ];
    expect(buildAnchorMap(events).get('e5100')).toBe('checking "Remember me"');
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

  it('still prefers an error over a checkbox change', () => {
    const events: SessionEvent[] = [
      ev({ type: 'input', t: 4000, payload: { descriptor: { tag: 'input', text: 'Remember me' }, value: 'on', redacted: false, inputType: 'checkbox', checked: true } } as any),
      ev({ type: 'error', t: 4300, payload: { origin: 'exception', message: 'TypeError: x is undefined' } } as any),
      ev({ type: 'voice-segment', t: 4100, payload: { tStart: 4100, tEnd: 6000, transcript: 'see the crash' } } as any),
    ];
    expect(buildAnchorMap(events).get('e4100')).toContain('error fired');
  });

  it('describes nav and mutating/failed requests', () => {
    expect(briefEventLabel(ev({ type: 'nav', t: 0, payload: { url: 'https://a.com/dashboard' } } as any))).toBe('on /dashboard');
    expect(briefEventLabel(ev({ type: 'net-request', t: 0, payload: { requestId: '1', method: 'POST', url: 'https://a.com/api/pay', status: 500, requestHeaders: [], responseHeaders: [] } } as any))).toContain('500 POST /api/pay');
  });
});
