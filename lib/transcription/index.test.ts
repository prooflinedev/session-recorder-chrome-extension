import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { silentWavBlob } from '@/entrypoints/sidepanel/components/settings-utils';
import {
  defaultTranscriptionModel,
  PROVIDERS,
  providerMeta,
  transcribe,
} from './index';

describe('transcribe integration with Settings defaults and Test WAV blob', () => {
  beforeEach(() => {
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => { }),
        },
      },
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('uses OpenAI default gpt-4o-transcribe with json format and matching WAV bytes', async () => {
    const fetchMock = vi.fn(async () => Response.json({ text: '' }));
    vi.stubGlobal('fetch', fetchMock);

    const wav = silentWavBlob();
    const expectedBytes = new Uint8Array(await wav.arrayBuffer());
    const meta = providerMeta('openai');
    expect(meta?.defaultModel).toBe('gpt-4o-transcribe');

    const result = await transcribe(wav, {
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: meta?.defaultBaseUrl,
      model: undefined,
    });

    expect(result).toEqual({ text: '' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
    const form = init.body as FormData;
    expect(form.get('model')).toBe('gpt-4o-transcribe');
    expect(form.get('response_format')).toBe('json');
    const file = form.get('file') as File;
    expect(file.name).toBe('audio.wav');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(expectedBytes);
  });

  it('sends matching WAV bytes and metadata for Deepgram and ElevenLabs defaults too', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ text: '', results: { channels: [] } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const wav = silentWavBlob();
    const expectedBytes = new Uint8Array(await wav.arrayBuffer());

    const dg = PROVIDERS.find((p) => p.id === 'deepgram')!;
    await transcribe(wav, {
      provider: 'deepgram',
      apiKey: 'dg-test',
      baseUrl: dg.defaultBaseUrl,
      model: dg.defaultModel,
    });
    const [, dgInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((dgInit.headers as Record<string, string>)['Content-Type']).toBe(
      'audio/wav',
    );
    expect(new Uint8Array(await (dgInit.body as Blob).arrayBuffer())).toEqual(
      expectedBytes,
    );

    const el = PROVIDERS.find((p) => p.id === 'elevenlabs')!;
    await transcribe(wav, {
      provider: 'elevenlabs',
      apiKey: 'el-test',
      baseUrl: el.defaultBaseUrl,
      model: el.defaultModel,
    });
    const [, elInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    const elFile = (elInit.body as FormData).get('file') as File;
    expect(elFile.name).toBe('audio.wav');
    expect(new Uint8Array(await elFile.arrayBuffer())).toEqual(expectedBytes);
  });

  it('resolves UI defaultModel placeholders for official OpenAI vs custom endpoints', () => {
    expect(defaultTranscriptionModel('openai', '')).toBe('gpt-4o-transcribe');
    expect(defaultTranscriptionModel('openai', 'https://api.openai.com/v1')).toBe(
      'gpt-4o-transcribe',
    );
    expect(defaultTranscriptionModel('openai', 'http://localhost:8000/v1')).toBe(
      'whisper-1',
    );
    expect(defaultTranscriptionModel('deepgram', 'https://dg.example.com/v1/listen')).toBe(
      'nova-3',
    );
    expect(defaultTranscriptionModel('elevenlabs')).toBe('scribe_v2');
  });
});
