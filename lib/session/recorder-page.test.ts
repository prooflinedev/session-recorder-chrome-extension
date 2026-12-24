import { afterEach, expect, it, vi } from 'vitest';

class PretendRecorder {
  static isTypeSupported = () => true;
  state = 'inactive';
  onstop?: () => void;
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
}

afterEach(() => vi.unstubAllGlobals());

it('tells a restarted worker what the microphone and the video do', async () => {
  let receive!: (message: unknown, sender: unknown, answer: (value: unknown) => void) => boolean;
  vi.stubGlobal('chrome', { runtime: {
    onMessage: { addListener: (listener: typeof receive) => { receive = listener; } },
    sendMessage: async () => undefined,
  } });
  vi.stubGlobal('MediaRecorder', PretendRecorder);
  const stream = { getTracks: () => [], getAudioTracks: () => [], getVideoTracks: () => [] };
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
  const pen = new Proxy({}, { get: () => () => {}, set: () => true });
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => pen, captureStream: () => stream }) });
  await import('@/entrypoints/offscreen/main');
  const send = (message: object) => new Promise((resolve) => {
    if (!receive(message, {}, resolve)) resolve(undefined);
  });
  const state = () => send({ kind: 'recorder/state' });

  expect(await state()).toMatchObject({ mic: 'idle', video: 'idle' });
  await send({ kind: 'audio/start', sessionId: 's', startedAt: Date.now() });
  await send({ kind: 'video/start', sessionId: 's', startedAt: Date.now(), tabId: 7, streamId: '' });
  expect(await state()).toEqual({ mic: 'recording', streaming: false, video: 'recording', videoTabId: 7 });
  await send({ kind: 'audio/pause' });
  await send({ kind: 'video/pause' });
  expect(await state()).toMatchObject({ mic: 'paused', video: 'paused' });
  await send({ kind: 'audio/stop' });
  await send({ kind: 'video/stop' });
  expect(await state()).toMatchObject({ mic: 'idle', video: 'idle' });
});
