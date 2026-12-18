/** Unit tests for ending a session that was live when the browser closed. */
import { describe, it, expect } from 'vitest';
import { BROWSER_CLOSED_NOTE, endInterruptedSession } from './interrupted';
import { makeDefaultSettings } from './settings';
import type { Session, SessionEvent } from './types';

const STARTED = 1_700_000_000_000;

function session(over: Partial<Session> = {}): Session {
  return {
    id: 'ses_1',
    name: 'Login',
    startedAt: STARTED,
    initialUrl: 'https://example.test/login',
    tabs: [
      { tabId: 11, url: 'https://example.test/login', title: 'Login', role: 'primary', attached: true, attachedAt: STARTED },
      { tabId: 12, url: 'https://example.test/help', title: 'Help', role: 'adopted', attached: false, attachedAt: STARTED + 500, detachedAt: STARTED + 900 },
    ],
    settings: makeDefaultSettings(),
    status: 'recording',
    // Stale: saved at the last heartbeat, before the second click.
    counts: { click: 1 },
    assetBytes: 0,
    ...over,
  };
}

function click(id: string, t: number): SessionEvent {
  return {
    id, sessionId: 'ses_1', t, tabId: 11, type: 'click', importance: 40,
    payload: { descriptor: { tag: 'button' }, modifiers: [] },
  } as SessionEvent;
}

function voice(id: string, t: number, tEnd: number): SessionEvent {
  return {
    id, sessionId: 'ses_1', t, type: 'voice-segment', importance: 90,
    payload: { assetId: 'ast_1', tStart: t, tEnd, transcript: null },
  } as SessionEvent;
}

function video(id: string, t: number, tEnd: number): SessionEvent {
  return {
    id, sessionId: 'ses_1', t, type: 'video-segment', importance: 60,
    payload: { assetId: 'ast_2', tStart: t, tEnd },
  } as SessionEvent;
}

describe('endInterruptedSession', () => {
  it('ends at the last recorded event, not when the browser came back', () => {
    const { session: ended } = endInterruptedSession(
      session(), [click('e1', 1_000), click('e2', 77_000)], 'evt_note',
    );
    expect(ended.status).toBe('stopped');
    expect(ended.endedAt).toBe(STARTED + 77_000);
  });

  it('ends a session with no events at its start', () => {
    const { session: ended, note } = endInterruptedSession(session(), [], 'evt_note');
    expect(ended.endedAt).toBe(STARTED);
    expect(note.t).toBe(0);
  });

  it('uses the end of a voice segment that outlasts the later events', () => {
    const { session: ended } = endInterruptedSession(
      session(), [voice('v1', 1_000, 90_000), click('e2', 60_000)], 'evt_note',
    );
    expect(ended.endedAt).toBe(STARTED + 90_000);
  });

  it('uses the end of a video segment', () => {
    const { session: ended } = endInterruptedSession(
      session(), [click('e1', 1_000), video('vid1', 2_000, 45_000)], 'evt_note',
    );
    expect(ended.endedAt).toBe(STARTED + 45_000);
  });

  it('ends a paused session the same way', () => {
    const { session: ended } = endInterruptedSession(
      session({ status: 'paused' }), [click('e1', 5_000)], 'evt_note',
    );
    expect(ended.status).toBe('stopped');
    expect(ended.endedAt).toBe(STARTED + 5_000);
  });

  it('marks every tab detached, keeping an earlier detach time', () => {
    const { session: ended } = endInterruptedSession(
      session(), [click('e1', 3_000)], 'evt_note',
    );
    expect(ended.tabs.map((t) => t.attached)).toEqual([false, false]);
    expect(ended.tabs[0]!.detachedAt).toBe(STARTED + 3_000);
    expect(ended.tabs[1]!.detachedAt).toBe(STARTED + 900);
  });

  it('adds a warning note at the end time saying the browser was closed', () => {
    const { note } = endInterruptedSession(session(), [click('e1', 3_000)], 'evt_note');
    expect(note).toMatchObject({
      id: 'evt_note',
      sessionId: 'ses_1',
      t: 3_000,
      type: 'session-note',
      payload: { kind: 'warning', text: BROWSER_CLOSED_NOTE },
    });
  });

  it('recounts events from storage, including the note', () => {
    const { session: ended } = endInterruptedSession(
      session(), [click('e1', 1_000), click('e2', 2_000), voice('v1', 3_000, 4_000)], 'evt_note',
    );
    expect(ended.counts).toEqual({ click: 2, 'voice-segment': 1, 'session-note': 1 });
  });

  it('leaves the stored session it was given unchanged', () => {
    const input = session();
    const before = structuredClone(input);
    endInterruptedSession(input, [click('e1', 1_000)], 'evt_note');
    expect(input).toEqual(before);
  });
});
