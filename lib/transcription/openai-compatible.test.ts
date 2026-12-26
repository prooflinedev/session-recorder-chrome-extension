import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleProvider } from './openai-compatible';
import { audioFileMeta, type TranscriptionConfig } from './provider';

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

  it('defaults to gpt-4o-transcribe with response_format=json on api.openai.com', async () => {
    const fetchMock = vi.fn(async () => Response.json({ text: 'Hello world' }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OpenAiCompatibleProvider();
    const result = await provider.transcribe(
      new Blob(['wav-data'], { type: 'audio/wav' }),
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
    expect(await file.text()).toBe('wav-data');
  });

  it('keeps whisper-1 and verbose_json as the default on custom compatible endpoints', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        text: 'Custom endpoint',
        words: [{ word: 'Custom', start: 0.1 }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await new OpenAiCompatibleProvider().transcribe(
      new Blob(['custom-bytes'], { type: 'audio/webm' }),
      { ...baseCfg, baseUrl: 'https://stt.example.com/v1/', model: '  ' },
    );

    const [url] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://stt.example.com/v1/audio/transcriptions');
    const form = uploadedForm(0, fetchMock);
    expect(form.get('model')).toBe('whisper-1');
    expect(form.get('response_format')).toBe('verbose_json');
    expect(await (form.get('file') as File).text()).toBe('custom-bytes');
    expect(result).toEqual({
      text: 'Custom endpoint',
      words: [{ word: 'Custom', t: 0.1 }],
    });
  });

  it.each([
    'gpt-4o-transcribe',
    'gpt-4o-mini-transcribe',
    'gpt-4o-transcribe-diarize',
    'gpt-transcribe',
  ])('uses response_format=json for %s on api.openai.com', async (model) => {
    const fetchMock = vi.fn(async () => Response.json({ text: 'ok' }));
    vi.stubGlobal('fetch', fetchMock);

    await new OpenAiCompatibleProvider().transcribe(
      new Blob(['webm-bytes'], { type: 'audio/webm;codecs=opus' }),
      { ...baseCfg, model, language: ' en ' },
    );

    const form = uploadedForm(0, fetchMock);
    expect(form.get('model')).toBe(model);
    expect(form.get('response_format')).toBe('json');
    expect(form.get('language')).toBe('en');
    const file = form.get('file') as File;
    expect(file.name).toBe('audio.webm');
    expect(await file.text()).toBe('webm-bytes');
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

  it('falls back to json once if a custom endpoint rejects verbose_json', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://stt.example.com/v1/audio/transcriptions');
      const form = init?.body as FormData;
      const format = form.get('response_format');
      const file = form.get('file') as File;
      expect(form.get('model')).toBe('gpt-local-transcribe');
      expect(form.get('language')).toBe('fr');
      expect(file.name).toBe('audio.wav');
      expect(file.type).toBe('audio/wav');
      expect(await file.text()).toBe('wav-retry-bytes');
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
      new Blob(['wav-retry-bytes'], { type: 'audio/wav' }),
      {
        ...baseCfg,
        baseUrl: 'https://stt.example.com/v1',
        model: 'gpt-local-transcribe',
        language: 'fr',
      },
    );

    expect(result).toEqual({ text: 'Fallback worked' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries an invalid verbose_json value when the endpoint lists json as supported', async () => {
    const formats: (FormDataEntryValue | null)[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const format = (init.body as FormData).get('response_format');
      formats.push(format);
      if (format === 'verbose_json') {
        return Response.json(
          {
            error: {
              message: "Invalid value: 'verbose_json'. Supported values are: 'json' and 'text'.",
            },
          },
          { status: 400 },
        );
      }
      return Response.json({ text: 'Recovered' });
    });

    const result = await new OpenAiCompatibleProvider().transcribe(
      new Blob(['audio'], { type: 'audio/webm' }),
      { ...baseCfg, baseUrl: 'https://stt.example.com/v1', model: 'gpt-local-transcribe' },
    );
    expect(formats).toEqual(['verbose_json', 'json']);
    expect(result.text).toBe('Recovered');
  });

  it('falls back once on HTTP 422 message rejection without error.param and surfaces retry errors', async () => {
    const retryOkMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const format = (init?.body as FormData).get('response_format');
      if (format === 'verbose_json') {
        return new Response(
          JSON.stringify({
            error: { message: "response_format 'verbose_json' is not supported" },
          }),
          { status: 422 },
        );
      }
      expect(format).toBe('json');
      return Response.json({ text: 'Recovered 422' });
    });
    vi.stubGlobal('fetch', retryOkMock);

    const recovered = await new OpenAiCompatibleProvider().transcribe(
      new Blob(['wav-422'], { type: 'audio/wav' }),
      { ...baseCfg, baseUrl: 'https://stt.example.com/v1', model: 'whisper-1' },
    );
    expect(recovered).toEqual({ text: 'Recovered 422' });
    expect(retryOkMock).toHaveBeenCalledTimes(2);

    const retryFailMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const format = (init?.body as FormData).get('response_format');
      if (format === 'verbose_json') {
        return new Response('unsupported response_format', { status: 422 });
      }
      return new Response('Upstream error', { status: 500 });
    });
    vi.stubGlobal('fetch', retryFailMock);

    await expect(
      new OpenAiCompatibleProvider().transcribe(
        new Blob(['wav-fail'], { type: 'audio/wav' }),
        { ...baseCfg, baseUrl: 'https://stt.example.com/v1', model: 'whisper-1' },
      ),
    ).rejects.toThrow('openai STT failed: 500 Upstream error');
    expect(retryFailMock).toHaveBeenCalledTimes(2);

    const pydanticMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const format = (init?.body as FormData).get('response_format');
      if (format === 'verbose_json') {
        return new Response(
          JSON.stringify({
            detail: [
              {
                type: 'enum',
                loc: ['body', 'response_format'],
                msg: "Input should be 'json' or 'text'",
                input: 'verbose_json',
              },
            ],
          }),
          { status: 422 },
        );
      }
      expect(format).toBe('json');
      return Response.json({ text: 'Recovered Pydantic 422' });
    });
    vi.stubGlobal('fetch', pydanticMock);

    const pydanticRecovered = await new OpenAiCompatibleProvider().transcribe(
      new Blob(['wav-pydantic'], { type: 'audio/wav' }),
      { ...baseCfg, baseUrl: 'https://stt.example.com/v1', model: 'whisper-1' },
    );
    expect(pydanticRecovered).toEqual({ text: 'Recovered Pydantic 422' });
    expect(pydanticMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry FastAPI 422 validation errors involving other fields', async () => {
    const cases = [
      JSON.stringify({
        detail: [
          { loc: ['body', 'response_format'], msg: 'Invalid enum value' },
          { loc: ['body', 'language'], msg: 'Invalid language' },
        ],
      }),
      JSON.stringify({
        detail: "Invalid language 'zz' for response_format=verbose_json",
      }),
      JSON.stringify({ detail: [] }),
    ];

    for (const errorBody of cases) {
      const fetchMock = vi.fn(async () => new Response(errorBody, { status: 422 }));
      vi.stubGlobal('fetch', fetchMock);
      await expect(
        new OpenAiCompatibleProvider().transcribe(new Blob(['bad']), {
          ...baseCfg,
          baseUrl: 'https://stt.example.com/v1',
          model: 'whisper-1',
          language: 'zz',
        }),
      ).rejects.toThrow('openai STT failed: 422');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('requests verbose_json for custom aliases on custom compatible endpoints', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        text: 'Local server',
        words: [{ word: 'Local', start: 0.2 }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await new OpenAiCompatibleProvider().transcribe(
      new Blob(['local-bytes'], { type: 'audio/webm' }),
      { ...baseCfg, baseUrl: 'http://localhost:8000/v1', model: 'gpt-local-transcribe' },
    );

    const form = uploadedForm(0, fetchMock);
    expect(form.get('response_format')).toBe('verbose_json');
    expect(await (form.get('file') as File).text()).toBe('local-bytes');
    expect(result).toEqual({
      text: 'Local server',
      words: [{ word: 'Local', t: 0.2 }],
    });
  });

  it.each([
    "Invalid value: 'verbose_json'. Supported values are: 'text' and 'srt'.",
    JSON.stringify({
      error: {
        param: 'language',
        message: "Invalid language 'zz' for response_format=verbose_json",
      },
    }),
    "Invalid language 'zz' for response_format=verbose_json",
    'Invalid request for response_format=verbose_json: language must be ISO-639-1',
    JSON.stringify({ error: { message: 'Invalid audio file' } }),
  ])('does not retry unrelated 400 error: %s', async (errorBody) => {
    const fetchMock = vi.fn(async () => new Response(errorBody, { status: 400 }));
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
  ])('maps blob MIME %j to filename %s and preserves bytes', async (mime, expectedName) => {
    const fetchMock = vi.fn(async () => Response.json({ text: '' }));
    vi.stubGlobal('fetch', fetchMock);

    const payload = `bytes-${expectedName}`;
    await new OpenAiCompatibleProvider().transcribe(
      new Blob([payload], mime ? { type: mime } : undefined),
      baseCfg,
    );

    const file = uploadedForm(0, fetchMock).get('file') as File;
    expect(file.name).toBe(expectedName);
    expect(await file.text()).toBe(payload);
  });

  it('returns a fresh fallback metadata object on each lookup miss', () => {
    const first = audioFileMeta(new Blob(['a']));
    first.filename = 'mutated.bin';
    first.contentType = 'application/octet-stream';

    const second = audioFileMeta(new Blob(['b'], { type: 'constructor' }));
    expect(second).toEqual({ filename: 'audio.webm', contentType: 'audio/webm' });
  });
});
