import { afterEach, describe, expect, it, vi } from 'vitest';
import { ElevenLabsProvider } from './elevenlabs';
import type { TranscriptionConfig } from './provider';

const cfg: TranscriptionConfig = {
  provider: 'elevenlabs',
  apiKey: 'el-test-key',
};

describe('elevenlabs', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('derives upload filename from blob MIME type and sends expected fields', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        text: 'Hello ElevenLabs',
        words: [
          { word: 'Hello', start: 0.0 },
          { text: 'ElevenLabs', start: 0.5 },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await new ElevenLabsProvider().transcribe(
      new Blob(['wav'], { type: 'audio/wav' }),
      { ...cfg, model: '  ', baseUrl: '  ', language: ' en ' },
    );

    expect(result).toEqual({
      text: 'Hello ElevenLabs',
      words: [
        { word: 'Hello', t: 0 },
        { word: 'ElevenLabs', t: 0.5 },
      ],
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.elevenlabs.io/v1/speech-to-text');
    expect((init.headers as Record<string, string>)['xi-api-key']).toBe('el-test-key');

    const form = init.body as FormData;
    expect(form.get('model_id')).toBe('scribe_v2');
    expect(form.get('language_code')).toBe('en');
    expect((form.get('file') as File).name).toBe('audio.wav');
  });

  it('surfaces HTTP failures cleanly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Unauthorized', { status: 401 })),
    );

    await expect(
      new ElevenLabsProvider().transcribe(new Blob(['audio']), cfg),
    ).rejects.toThrow('elevenlabs STT failed: 401 Unauthorized');
  });
});
