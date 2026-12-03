import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleProvider } from './openai-compatible';
import type { TranscriptionConfig } from './provider';

const baseCfg: TranscriptionConfig = {
  provider: 'openai',
  apiKey: 'sk-test-key',
};

function uploadedForm(callIndex = 0, fetchMock = vi.mocked(fetch)): FormData {
  const init = fetchMock.mock.calls[callIndex]![1] as RequestInit;
  return init.body as FormData;
}

describe('openai-compatible', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('defaults to gpt-4o-transcribe with response_format=json', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ text: 'Hello world' }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OpenAiCompatibleProvider();
    const result = await provider.transcribe(
      new Blob(['wav'], { type: 'audio/wav' }),
      { ...baseCfg, model: '   ', baseUrl: 'https://api.openai.com/v1///', language: '  ' },
    );

    expect(result).toEqual({ text: 'Hello world' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer sk-test-key',
    );

    const form = uploadedForm(0, fetchMock);
    expect(form.get('model')).toBe('gpt-4o-transcribe');
    expect(form.get('response_format')).toBe('json');
    expect(form.get('language')).toBeNull();
    const file = form.get('file') as File;
    expect(file.name).toBe('audio.wav');
  });

  it.each([
    'gpt-4o-transcribe',
    'gpt-4o-mini-transcribe',
    'gpt-4o-transcribe-diarize',
  ])('uses response_format=json for %s', async (model) => {
    const fetchMock = vi.fn(async () => Response.json({ text: 'ok' }));
    vi.stubGlobal('fetch', fetchMock);

    await new OpenAiCompatibleProvider().transcribe(
      new Blob(['audio'], { type: 'audio/webm;codecs=opus' }),
      { ...baseCfg, model, language: ' en ' },
    );

    const form = uploadedForm(0, fetchMock);
    expect(form.get('model')).toBe(model);
    expect(form.get('response_format')).toBe('json');
    expect(form.get('language')).toBe('en');
    const file = form.get('file') as File;
    expect(file.name).toBe('audio.webm');
  });

  it.each(['whisper-1', 'whisper-large-v3'])(
    'uses response_format=verbose_json for %s and parses word timings',
    async (model) => {
      const fetchMock = vi.fn(async () =>
        Response.json({
          text: 'Checkout failed',
          words: [
            { word: 'Checkout', start: 0.1 },
            { word: 'failed', start: 0.6 },
          ],
        }),
      );
      vi.stubGlobal('fetch', fetchMock);

      const result = await new OpenAiCompatibleProvider().transcribe(
        new Blob(['audio']),
        { ...baseCfg, model },
      );

      const form = uploadedForm(0, fetchMock);
      expect(form.get('response_format')).toBe('verbose_json');
      expect((form.get('file') as File).name).toBe('audio.webm');
      expect(result).toEqual({
        text: 'Checkout failed',
        words: [
          { word: 'Checkout', t: 0.1 },
          { word: 'failed', t: 0.6 },
        ],
      });
    },
  );

  it('falls back to segments when words are omitted in verbose_json', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        text: 'Segment one',
        segments: [{ text: 'Segment one', start: 1.25 }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await new OpenAiCompatibleProvider().transcribe(
      new Blob(['audio']),
      { ...baseCfg, model: 'whisper-1' },
    );

    expect(result).toEqual({
      text: 'Segment one',
      words: [{ word: 'Segment one', t: 1.25 }],
    });
  });

  it('falls back to json once if a whisper-named endpoint rejects verbose_json', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const form = init?.body as FormData;
      const format = form.get('response_format');
      expect(form.get('model')).toBe('custom-whisper-proxy');
      expect(form.get('language')).toBe('fr');
      expect((form.get('file') as File).name).toBe('audio.wav');
      expect((init?.headers as Record<string, string>).Authorization).toBe(
        'Bearer sk-test-key',
      );
      if (format === 'verbose_json') {
        return new Response(
          JSON.stringify({
            error: {
              param: 'response_format',
              message: "response_format 'verbose_json' is not supported",
            },
          }),
          { status: 400 },
        );
      }
      expect(format).toBe('json');
      return Response.json({ text: 'Fallback worked' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await new OpenAiCompatibleProvider().transcribe(
      new Blob(['audio'], { type: 'audio/wav' }),
      {
        ...baseCfg,
        baseUrl: 'https://stt.example.com/v1',
        model: 'custom-whisper-proxy',
        language: 'fr',
      },
    );

    expect(result).toEqual({ text: 'Fallback worked' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('requests verbose_json for non-Whisper aliases on custom compatible endpoints', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        text: 'Local server',
        words: [{ word: 'Local', start: 0.2 }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await new OpenAiCompatibleProvider().transcribe(
      new Blob(['audio'], { type: 'audio/webm' }),
      { ...baseCfg, baseUrl: 'http://localhost:8000/v1', model: 'large-v3' },
    );

    expect(uploadedForm(0, fetchMock).get('response_format')).toBe('verbose_json');
    expect(result).toEqual({
      text: 'Local server',
      words: [{ word: 'Local', t: 0.2 }],
    });
  });

  it('does not retry when a 400 rejects another parameter even if response_format is echoed', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              param: 'language',
              message: "Invalid language 'zz' for response_format=verbose_json",
            },
          }),
          { status: 400 },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      new OpenAiCompatibleProvider().transcribe(new Blob(['bad']), {
        ...baseCfg,
        model: 'whisper-1',
        language: 'zz',
      }),
    ).rejects.toThrow('openai STT failed: 400');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry unrelated 400 errors', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'Invalid audio file' } }), {
          status: 400,
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      new OpenAiCompatibleProvider().transcribe(new Blob(['bad']), {
        ...baseCfg,
        model: 'whisper-1',
      }),
    ).rejects.toThrow('openai STT failed: 400');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['audio/wav', 'audio.wav'],
    ['audio/x-wav', 'audio.wav'],
    ['audio/webm;codecs=opus', 'audio.webm'],
    ['audio/ogg; codecs=opus', 'audio.ogg'],
    ['audio/mp4', 'audio.mp4'],
    ['audio/m4a', 'audio.m4a'],
    ['audio/mpeg', 'audio.mp3'],
    ['audio/flac', 'audio.flac'],
    ['constructor', 'audio.webm'],
    ['toString', 'audio.webm'],
    ['', 'audio.webm'],
  ])('maps blob MIME %j to filename %s', async (mime, expectedName) => {
    const fetchMock = vi.fn(async () => Response.json({ text: '' }));
    vi.stubGlobal('fetch', fetchMock);

    await new OpenAiCompatibleProvider().transcribe(
      new Blob(['audio'], mime ? { type: mime } : undefined),
      baseCfg,
    );

    const file = uploadedForm(0, fetchMock).get('file') as File;
    expect(file.name).toBe(expectedName);
  });
});
