import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeepgramProvider } from './deepgram';
import type { TranscriptionConfig } from './provider';

const cfg: TranscriptionConfig = { provider: 'deepgram', apiKey: 'k', model: 'nova-3' };

async function requestedLanguage(config: TranscriptionConfig): Promise<string | null> {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ results: { channels: [] } })));
  vi.stubGlobal('fetch', fetchMock);
  await new DeepgramProvider().transcribe(new Blob(['audio']), config);
  const [url] = fetchMock.mock.calls[0] as unknown as [string];
  return new URL(url).searchParams.get('language');
}

describe('deepgram', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends language=multi when no language is set, so non-English speech is detected', async () => {
    expect(await requestedLanguage(cfg)).toBe('multi');
    expect(await requestedLanguage({ ...cfg, model: undefined })).toBe('multi');
    expect(await requestedLanguage({ ...cfg, language: 'es' })).toBe('es');
    expect(await requestedLanguage({ ...cfg, model: 'enhanced' })).toBeNull();
  });

  it.each([
    ['audio/wav', 'audio/wav'],
    ['audio/webm;codecs=opus', 'audio/webm'],
    ['audio/ogg; codecs=opus', 'audio/ogg'],
    ['', 'audio/webm'],
  ])('sends Content-Type matching blob MIME %j -> %s', async (mime, expectedType) => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ results: { channels: [] } })),
    );
    vi.stubGlobal('fetch', fetchMock);

    await new DeepgramProvider().transcribe(
      new Blob(['audio'], mime ? { type: mime } : undefined),
      { ...cfg, baseUrl: '  ', model: '  ', language: '  ' },
    );

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('https://api.deepgram.com/v1/listen?');
    expect(new URL(url).searchParams.get('model')).toBe('nova-3');
    expect(new URL(url).searchParams.get('language')).toBe('multi');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe(expectedType);
  });

  it('trims custom baseUrl, model, and language and preserves uploaded audio bytes', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ results: { channels: [] } })),
    );
    vi.stubGlobal('fetch', fetchMock);

    await new DeepgramProvider().transcribe(
      new Blob(['dg-custom-bytes'], { type: 'audio/wav' }),
      {
        ...cfg,
        baseUrl: '  https://dg.example.com/v1/listen  ',
        model: ' whisper-2 ',
        language: ' fr ',
      },
    );

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe('https://dg.example.com/v1/listen');
    expect(parsed.searchParams.get('model')).toBe('whisper-2');
    expect(parsed.searchParams.get('language')).toBe('fr');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('audio/wav');
    expect(await (init.body as Blob).text()).toBe('dg-custom-bytes');
  });
});
