/**
 * Speech-to-text provider abstraction.
 *
 * Defines the common shape every transcription backend implements so the rest
 * of the extension can transcribe a voice segment without caring which vendor
 * (OpenAI-compatible, Deepgram, ElevenLabs) is configured.
 */

export interface TranscriptionResult {
  text: string;
  words?: { word: string; t: number }[];
}

export interface TranscriptionConfig {
  /** Managed capture never carries a personal provider key. */
  managed?: boolean;
  requestId?: string;
  organizationId?: string;
  provider: 'openai' | 'deepgram' | 'elevenlabs';
  baseUrl?: string;
  model?: string;
  apiKey: string;
  language?: string;
  /** Ephemeral page vocabulary; never part of saved credentials. */
  keyterms?: string[];
}

export interface TranscriptionProvider {
  transcribe(audio: Blob, config: TranscriptionConfig): Promise<TranscriptionResult>;
}

export interface AudioFileMeta {
  filename: string;
  contentType: string;
}

const AUDIO_FORMATS = new Map<string, { ext: string; contentType: string }>([
  ['audio/webm', { ext: 'webm', contentType: 'audio/webm' }],
  ['video/webm', { ext: 'webm', contentType: 'audio/webm' }],
  ['audio/wav', { ext: 'wav', contentType: 'audio/wav' }],
  ['audio/wave', { ext: 'wav', contentType: 'audio/wav' }],
  ['audio/x-wav', { ext: 'wav', contentType: 'audio/wav' }],
  ['audio/ogg', { ext: 'ogg', contentType: 'audio/ogg' }],
  ['audio/mp4', { ext: 'mp4', contentType: 'audio/mp4' }],
  ['audio/m4a', { ext: 'm4a', contentType: 'audio/mp4' }],
  ['audio/x-m4a', { ext: 'm4a', contentType: 'audio/mp4' }],
  ['audio/mpeg', { ext: 'mp3', contentType: 'audio/mpeg' }],
  ['audio/mp3', { ext: 'mp3', contentType: 'audio/mpeg' }],
  ['audio/flac', { ext: 'flac', contentType: 'audio/flac' }],
  ['audio/x-flac', { ext: 'flac', contentType: 'audio/flac' }],
]);

const DEFAULT_AUDIO_FORMAT: AudioFileMeta = {
  filename: 'audio.webm',
  contentType: 'audio/webm',
};

/** Resolve an upload filename and normalized Content-Type from an audio Blob's MIME type. */
export function audioFileMeta(audio: Blob): AudioFileMeta {
  const baseMime = audio.type.split(';')[0]?.trim().toLowerCase() ?? '';
  const match = AUDIO_FORMATS.get(baseMime);
  if (!match) return DEFAULT_AUDIO_FORMAT;
  return { filename: `audio.${match.ext}`, contentType: match.contentType };
}
