import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { silentWavBlob } from '@/entrypoints/sidepanel/components/settings-utils';
import { PROVIDERS, providerMeta, transcribe } from './index';

describe('transcribe integration with Settings defaults and Test WAV blob', () => {
  beforeEach(() => {
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => {}),
        },
      },
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('uses OpenAI default gpt-4o-transcribe with json format and audio.wav', async () => {
    const fetchMock = vi.fn(async () => Response.json({ text: '' }));
    vi.stubGlobal('fetch', fetchMock);

    const meta = providerMeta('openai');
    expect(meta?.defaultModel).toBe('gpt-4o-transcribe');

    const result = await transcribe(silentWavBlob(), {
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: meta?.defaultBaseUrl,
      model: meta?.defaultModel,
    });

    expect(result).toEqual({ text: '' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
    const form = init.body as FormData;
    expect(form.get('model')).toBe('gpt-4o-transcribe');
    expect(form.get('response_format')).toBe('json');
    expect((form.get('file') as File).name).toBe('audio.wav');
  });

  it('sends audio.wav / audio/wav for Deepgram and ElevenLabs defaults too', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ text: '', results: { channels: [] } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const dg = PROVIDERS.find((p) => p.id === 'deepgram')!;
    await transcribe(silentWavBlob(), {
      provider: 'deepgram',
      apiKey: 'dg-test',
      baseUrl: dg.defaultBaseUrl,
      model: dg.defaultModel,
    });
    const [, dgInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((dgInit.headers as Record<string, string>)['Content-Type']).toBe(
      'audio/wav',
    );

    const el = PROVIDERS.find((p) => p.id === 'elevenlabs')!;
    await transcribe(silentWavBlob(), {
      provider: 'elevenlabs',
      apiKey: 'el-test',
      baseUrl: el.defaultBaseUrl,
      model: el.defaultModel,
    });
    const [, elInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(((elInit.body as FormData).get('file') as File).name).toBe('audio.wav');
  });
});
