/**
 * OpenAI-compatible speech-to-text provider.
 *
 * POSTs the audio as multipart/form-data to `${baseUrl}/audio/transcriptions`.
 * Official OpenAI `gpt-4o-*` / non-Whisper models use `json` directly (since
 * they reject `verbose_json`); Whisper models and custom OpenAI-compatible
 * endpoints request `verbose_json` for timestamps and fall back to `json` if
 * the server rejects `response_format=verbose_json`.
 */

import {
  audioFileMeta,
  type TranscriptionConfig,
  type TranscriptionProvider,
  type TranscriptionResult,
} from './provider';

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-transcribe';

type OpenAiResponseFormat = 'json' | 'verbose_json';

interface OpenAiWord {
  word?: unknown;
  start?: unknown;
}

interface OpenAiSegment {
  text?: unknown;
  start?: unknown;
}

interface OpenAiResponse {
  text?: unknown;
  words?: unknown;
  segments?: unknown;
}

function isOfficialOpenAiBase(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).origin === 'https://api.openai.com';
  } catch {
    return baseUrl === DEFAULT_BASE_URL;
  }
}

function supportsVerboseJson(model: string, baseUrl: string): boolean {
  if (/gpt-.*transcribe/i.test(model)) return false;
  if (isOfficialOpenAiBase(baseUrl)) return /whisper/i.test(model);
  // Custom OpenAI-compatible servers may use arbitrary aliases (e.g. `large-v3`)
  // that still support `verbose_json` word/segment timings.
  return true;
}

function isUnsupportedVerboseJsonError(status: number, body: string): boolean {
  if (status !== 400) return false;
  let text = body;
  try {
    const parsed = JSON.parse(body) as {
      error?: { param?: unknown; message?: unknown };
    };
    const param = parsed?.error?.param;
    if (typeof param === 'string' && param.length > 0) {
      return param === 'response_format';
    }
    if (typeof parsed?.error?.message === 'string') {
      text = parsed.error.message;
    }
  } catch {
    /* non-JSON body: fall back to phrase check */
  }
  return (
    /(?:response_format|verbose_json)[^.\n]{0,80}(?:not compatible|not supported|unsupported|invalid|unknown|unrecognized)/i.test(
      text,
    ) ||
    /(?:unsupported|invalid|unknown|unrecognized)[^.\n]{0,80}(?:response_format|verbose_json)/i.test(
      text,
    )
  );
}

async function postTranscription(
  url: string,
  apiKey: string,
  audio: Blob,
  filename: string,
  model: string,
  responseFormat: OpenAiResponseFormat,
  language?: string,
): Promise<Response> {
  const form = new FormData();
  form.append('file', audio, filename);
  form.append('model', model);
  form.append('response_format', responseFormat);
  if (language) form.append('language', language);

  return fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
}

export class OpenAiCompatibleProvider implements TranscriptionProvider {
  async transcribe(
    audio: Blob,
    config: TranscriptionConfig,
  ): Promise<TranscriptionResult> {
    const baseUrl = (config.baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const url = `${baseUrl}/audio/transcriptions`;
    const model = config.model?.trim() || DEFAULT_MODEL;
    const language = config.language?.trim() || undefined;
    const { filename } = audioFileMeta(audio);

    const initialFormat: OpenAiResponseFormat = supportsVerboseJson(model, baseUrl)
      ? 'verbose_json'
      : 'json';
    let res = await postTranscription(
      url,
      config.apiKey,
      audio,
      filename,
      model,
      initialFormat,
      language,
    );

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      if (
        initialFormat === 'verbose_json' &&
        isUnsupportedVerboseJsonError(res.status, body)
      ) {
        res = await postTranscription(
          url,
          config.apiKey,
          audio,
          filename,
          model,
          'json',
          language,
        );
        if (!res.ok) {
          const retryBody = await res.text().catch(() => '');
          throw new Error(`openai STT failed: ${res.status} ${retryBody}`);
        }
      } else {
        throw new Error(`openai STT failed: ${res.status} ${body}`);
      }
    }

    const json = (await res.json()) as OpenAiResponse;
    const text = typeof json.text === 'string' ? json.text : '';

    const words = parseWords(json);
    return words ? { text, words } : { text };
  }
}

function parseWords(json: OpenAiResponse): { word: string; t: number }[] | undefined {
  const out: { word: string; t: number }[] = [];

  if (Array.isArray(json.words)) {
    for (const raw of json.words as OpenAiWord[]) {
      if (!raw || typeof raw.word !== 'string') continue;
      const t = typeof raw.start === 'number' ? raw.start : 0;
      out.push({ word: raw.word, t });
    }
  } else if (Array.isArray(json.segments)) {
    for (const raw of json.segments as OpenAiSegment[]) {
      if (!raw || typeof raw.text !== 'string') continue;
      const t = typeof raw.start === 'number' ? raw.start : 0;
      out.push({ word: raw.text, t });
    }
  }

  return out.length > 0 ? out : undefined;
}
