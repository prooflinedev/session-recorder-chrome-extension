import { expect, it, vi } from 'vitest';

/** Finishes only when told to, as a real recorder does a little later. */
class SlowRecorder {
  static isTypeSupported = () => true;
  static last: SlowRecorder;
  state = 'inactive';
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;
  constructor() { SlowRecorder.last = this; }
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; }
  finish() {
    this.ondataavailable?.({ data: new Blob(['last words']) });
    this.onstop?.();
  }
}

it('answers both of two stops, after the last words were delivered', async () => {
  let receive!: (message: unknown, sender: unknown, answer: (value: unknown) => void) => boolean;
  const delivered: string[] = [];
  vi.stubGlobal('chrome', { runtime: {
    onMessage: { addListener: (listener: typeof receive) => { receive = listener; } },
    sendMessage: async (message: { kind: string }) => { delivered.push(message.kind); return { ok: true }; },
  } });
  vi.stubGlobal('MediaRecorder', SlowRecorder);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } });
  vi.stubGlobal('FileReader', class {
    result = 'data:audio/webm;base64,';
    onload?: () => void;
    onloadend?: () => void;
    readAsDataURL() { queueMicrotask(() => { this.onload?.(); this.onloadend?.(); }); }
  });
  await import('@/entrypoints/offscreen/main');
  const send = (message: object) => new Promise((resolve) => { receive(message, {}, resolve); });

  expect(await send({ kind: 'audio/start', sessionId: 's', startedAt: Date.now(), transcription: null })).toMatchObject({ ok: true });
  const both = Promise.all([send({ kind: 'audio/stop' }), send({ kind: 'audio/stop' })]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(delivered).not.toContain('audio/segment');
  SlowRecorder.last.finish();
  expect(await both).toEqual([{ ok: true }, { ok: true }]);
  expect(delivered).toContain('audio/segment');
  vi.unstubAllGlobals();
}, 3000);
