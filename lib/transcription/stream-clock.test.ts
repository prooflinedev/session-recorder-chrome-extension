import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamClock } from './stream-clock';

const RATE = 16_000;
const CHUNK_MS = 100;

describe('stream clock', () => {
  it('accumulates pauses and separates the two sides of each one', () => {
    const clock = new StreamClock(RATE);
    clock.sent(RATE, 1_000);
    clock.skipped();
    clock.skipped();
    clock.sent(RATE, 6_000);
    clock.skipped();
    clock.sent(RATE, 9_000);
    expect(clock.at(0.5)).toBe(500);
    expect(clock.at(1, 'end')).toBe(1_000);
    expect(clock.at(1)).toBe(5_000);
    expect(clock.at(2, 'end')).toBe(6_000);
    expect(clock.at(2.5)).toBe(8_500);
  });
});

/** Runs the offscreen document with a fake microphone, clock and Deepgram socket. */
describe('live Deepgram timestamps in the offscreen document', () => {
  const sent: { kind: string; tStart?: number; tEnd?: number; words?: { t: number }[] }[] = [];
  let control: (msg: object) => void;
  let socket: FakeSocket;
  let worklet: { port: { onmessage?: (e: { data: Float32Array }) => void } } | undefined;
  let moduleLoaded: () => void;

  class FakeSocket {
    static OPEN = 1;
    readyState = 0;
    onopen?: () => void;
    onmessage?: (e: { data: string }) => void;
    send = vi.fn();
    close = vi.fn();
    constructor() { socket = this; }
    open() { this.readyState = 1; this.onopen?.(); }
    result(start: number, duration: number) {
      this.onmessage?.({
        data: JSON.stringify({
          type: 'Results', is_final: true, start, duration,
          channel: { alternatives: [{ transcript: 'word', words: [{ word: 'word', start }] }] },
        }),
      });
      return sent.filter((m) => m.kind === 'transcript/final').at(-1);
    }
  }

  /** The microphone keeps delivering audio while the recording is paused. */
  const listen = async (ms: number) => {
    for (let t = 0; t < ms; t += CHUNK_MS) {
      await vi.advanceTimersByTimeAsync(CHUNK_MS);
      worklet?.port.onmessage?.({ data: new Float32Array((RATE * CHUNK_MS) / 1000) });
    }
  };

  beforeEach(async () => {
    sent.length = 0;
    worklet = undefined;
    vi.resetModules();
    vi.useFakeTimers({ now: 0 });
    const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
    vi.stubGlobal('chrome', {
      runtime: {
        getURL: (path: string) => path,
        sendMessage: async (msg: { kind: string }) => { sent.push(msg); },
        onMessage: {
          addListener: (listener: (msg: object, sender: object, respond: () => void) => void) => {
            control = (msg) => listener(msg, {}, () => {});
          },
        },
      },
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } });
    vi.stubGlobal('MediaRecorder', class {
      static isTypeSupported = () => true;
      state = 'inactive';
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; }
    });
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      sampleRate = RATE;
      audioWorklet = { addModule: () => new Promise<void>((resolve) => { moduleLoaded = resolve; }) };
      createMediaStreamSource = node;
      createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: () => {}, getByteTimeDomainData: () => {} });
      close = async () => {};
    });
    vi.stubGlobal('AudioWorkletNode', class {
      port = {};
      disconnect = vi.fn();
      constructor() { worklet = this; }
    });
    vi.stubGlobal('WebSocket', FakeSocket);
    await import('@/entrypoints/offscreen/main');
    control({
      kind: 'audio/start', sessionId: 's', startedAt: 0,
      transcription: { provider: 'deepgram', apiKey: 'test', model: 'nova-3' },
    });
    await vi.advanceTimersByTimeAsync(500);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const connect = async () => {
    socket.open();
    await vi.advanceTimersByTimeAsync(0);
    moduleLoaded();
    await vi.advanceTimersByTimeAsync(0);
  };

  it('places speech after a pause at the time it was spoken', async () => {
    await connect();
    await listen(2_000);
    control({ kind: 'audio/pause' });
    await listen(10_000);
    control({ kind: 'audio/resume' });
    await listen(1_000);

    expect(socket.result(2.5, 0.4)).toMatchObject({ tStart: 13_000, tEnd: 13_400, words: [{ t: 13_000 }] });
    // Deepgram can answer for audio from before the pause after the resume.
    expect(socket.result(1.5, 0.5)).toMatchObject({ tStart: 2_000, tEnd: 2_500, words: [{ t: 2_000 }] });
  });

  it('counts a pause that began before the connection opened', async () => {
    control({ kind: 'audio/pause' });
    await vi.advanceTimersByTimeAsync(2_500);
    await connect();
    await listen(5_000);
    control({ kind: 'audio/resume' });
    await listen(1_000);

    expect(socket.result(0.5, 0.3)).toMatchObject({ tStart: 8_500, tEnd: 8_800, words: [{ t: 8_500 }] });
  });

  it('counts a pause that began while the audio tap was loading', async () => {
    socket.open();
    await vi.advanceTimersByTimeAsync(0);
    control({ kind: 'audio/pause' });
    await vi.advanceTimersByTimeAsync(3_000);
    control({ kind: 'audio/resume' });
    moduleLoaded();
    await vi.advanceTimersByTimeAsync(0);
    await listen(1_000);

    expect(socket.result(0.5, 0.3)).toMatchObject({ tStart: 4_000, tEnd: 4_300 });
  });
});
