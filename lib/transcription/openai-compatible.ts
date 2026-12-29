/**
 * OpenAI-compatible speech-to-text provider.
 *
 * POSTs the audio as multipart/form-data to `${baseUrl}/audio/transcriptions`.
 * Official OpenAI endpoints default to `gpt-4o-transcribe` with `json` (and use
 * `verbose_json` for Whisper models); custom OpenAI-compatible endpoints default
 * to `whisper-1` and try `verbose_json` first, falling back once to `json` if
 * the server explicitly rejects `response_format=verbose_json`.
 */

import {
  audioFileMeta,
  type TranscriptionConfig,
  type TranscriptionProvider,
  type TranscriptionResult,
} from './provider';

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_OPENAI_MODEL = 'gpt-4o-transcribe';
const DEFAULT_COMPATIBLE_MODEL = 'whisper-1';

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

export function normalizeOpenAiBaseUrl(baseUrl?: string): string {
  return (baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function isOfficialOpenAiBase(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).origin === 'https://api.openai.com';
  } catch {
    return baseUrl === DEFAULT_BASE_URL;
  }
}

export function defaultOpenAiModel(baseUrl?: string): string {
  return isOfficialOpenAiBase(normalizeOpenAiBaseUrl(baseUrl))
    ? DEFAULT_OPENAI_MODEL
    : DEFAULT_COMPATIBLE_MODEL;
}

function supportsVerboseJson(model: string, baseUrl: string): boolean {
  if (isOfficialOpenAiBase(baseUrl)) return /whisper/i.test(model);
  return true;
}

function isUnsupportedVerboseJsonError(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  let text = body;
  try {
    const parsed = JSON.parse(body) as {
      error?: { param?: unknown; message?: unknown };
      detail?: unknown;
    };
    const param = parsed?.error?.param;
    if (typeof param === 'string' && param.length > 0) {
      return param === 'response_format';
    }
    if (typeof parsed?.error?.message === 'string') {
      text = parsed.error.message;
    } else if (Array.isArray(parsed?.detail)) {
      return (
        parsed.detail.length > 0 &&
        parsed.detail.every((entry: unknown) => {
          if (!entry || typeof entry !== 'object') return false;
          const loc = (entry as { loc?: unknown }).loc;
          return Array.isArray(loc) && loc[loc.length - 1] === 'response_format';
        })
      );
    } else if (typeof parsed?.detail === 'string') {
      text = parsed.detail;
    }
  } catch {
    /* non-JSON body: inspect raw error text */
  }
  return (
    /(?:response_format(?:\s+['"]?verbose_json['"]?)?|['"]?verbose_json['"]?)\s+is\s+(?:not compatible|not supported|unsupported|not allowed|not one of)/i.test(
      text,
    ) ||
    /(?:unsupported|unknown|unrecognized)\s+(?:response_format|format\s+['"]?verbose_json['"]?)/i.test(
      text,
    ) ||
    /response_format(?:\s+['"]?verbose_json['"]?)?(?:\s*:\s*|\s+)(?:must be|only supports|supported values)\b/i.test(
      text,
    ) ||
    /supported values\s+(?:for|of)\s+response_format\b/i.test(text) ||
    /invalid value:\s*['"]verbose_json['"]\.\s*supported values are:\s*[^.\n]*['"]json['"]/i.test(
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
    const baseUrl = normalizeOpenAiBaseUrl(config.baseUrl);
    const url = `${baseUrl}/audio/transcriptions`;
    const model = config.model?.trim() || defaultOpenAiModel(baseUrl);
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
