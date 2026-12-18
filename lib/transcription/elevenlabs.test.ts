import { afterEach, describe, expect, it, vi } from 'vitest';
import { ElevenLabsProvider } from './elevenlabs';
import type { TranscriptionConfig } from './provider';

const cfg: TranscriptionConfig = {
  provider: 'elevenlabs',
  apiKey: 'el-test-key',
};

describe('elevenlabs', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('derives upload filename from blob MIME type and sends expected fields and bytes', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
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
      new Blob(['wav-fixture-bytes'], { type: 'audio/wav' }),
      {
        ...cfg,
        model: '  ',
        baseUrl: '  ',
        language: ' en ',
        keyterms: ['Proofline'],
      },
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
    expect(form.getAll('keyterms')).toEqual(['Proofline']);
    const file = form.get('file') as File;
    expect(file.name).toBe('audio.wav');
    expect(await file.text()).toBe('wav-fixture-bytes');
  });

  it('trims custom baseUrl, ignores blank language, and sends keyterms only for scribe_v2 models', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ text: 'ok' }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await new ElevenLabsProvider().transcribe(
      new Blob(['webm-fixture-bytes'], { type: 'audio/webm;codecs=opus' }),
      {
        ...cfg,
        baseUrl: '  https://stt.elevenlabs.example/v1/speech-to-text  ',
        model: ' scribe_v2 ',
        language: '   ',
        keyterms: ['Proofline', 'Checkout'],
      },
    );
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://stt.elevenlabs.example/v1/speech-to-text',
    );
    const v2Form = fetchMock.mock.calls[0]![1]!.body as FormData;
    expect(v2Form.get('model_id')).toBe('scribe_v2');
    expect(v2Form.get('language_code')).toBeNull();
    expect(v2Form.getAll('keyterms')).toEqual(['Proofline', 'Checkout']);
    const v2File = v2Form.get('file') as File;
    expect(v2File.name).toBe('audio.webm');
    expect(await v2File.text()).toBe('webm-fixture-bytes');

    await new ElevenLabsProvider().transcribe(
      new Blob(['wav-v1-bytes'], { type: 'audio/wav' }),
      {
        ...cfg,
        model: 'scribe_v1',
        keyterms: ['Proofline'],
      },
    );
    const v1Form = fetchMock.mock.calls[1]![1]!.body as FormData;
    expect(v1Form.get('model_id')).toBe('scribe_v1');
    expect(v1Form.getAll('keyterms')).toEqual([]);
    const v1File = v1Form.get('file') as File;
    expect(v1File.name).toBe('audio.wav');
    expect(await v1File.text()).toBe('wav-v1-bytes');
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
