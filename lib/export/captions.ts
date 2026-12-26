import { isDictatedSpeech } from '@/lib/session/events';
import type { SessionEvent, VideoSegmentPayload } from '@/lib/session/types';

type Line = { t: number; tEnd: number; text: string | null };

/** One source for transcript.json, timeline captions and downloadable tracks. */
export function narrationTranscript(events: readonly SessionEvent[]): Line[] {
  return events
    .filter(
      (e): e is Extract<SessionEvent, { type: 'voice-segment' }> =>
        e.type === 'voice-segment' && !isDictatedSpeech(e),
    )
    .map(({ payload }) => ({ t: payload.tStart, tEnd: payload.tEnd, text: payload.transcript }));
}

function timestamp(ms: number): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const hours = two(Math.floor(ms / 3_600_000));
  const minutes = two(Math.floor(ms / 60_000) % 60);
  const seconds = two(Math.floor(ms / 1000) % 60);
  return `${hours}:${minutes}:${seconds}.${String(ms % 1000).padStart(3, '0')}`;
}

// One recognizer result is one cue. Keep blank lines, markup and literal
// arrows in the speaker's text from being interpreted as WebVTT syntax.
function plainText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Prepare the narration once, then generate a WebVTT track for each take. */
export function captionsFor(transcript: readonly Line[]) {
  const lines = transcript
    .filter(({ t, tEnd }) => Number.isFinite(t) && Number.isFinite(tEnd) && t >= 0 && tEnd > t)
    .map(({ t, tEnd, text }) => ({ t, tEnd, text: plainText(text ?? '') }))
    .filter(({ text }) => text)
    .sort((a, b) => a.t - b.t);

  return ({ tStart, tEnd }: VideoSegmentPayload): string | undefined => {
    if (!Number.isFinite(tStart) || !Number.isFinite(tEnd) || tStart < 0 || tEnd <= tStart) return;
    const cues: string[] = [];
    for (const line of lines) {
      if (line.t >= tEnd) break;
      if (line.tEnd <= tStart) continue;
      // Each WebM starts at zero, even when a pause separates two takes.
      const start = Math.round(Math.max(line.t, tStart) - tStart);
      const end = Math.round(Math.min(line.tEnd, tEnd) - tStart);
      if (end > start) cues.push(`${timestamp(start)} --> ${timestamp(end)}\n${line.text}\n\n`);
    }
    if (cues.length) return `WEBVTT\n\n${cues.join('')}`;
  };
}

export function videoCaptions(
  events: readonly SessionEvent[],
  transcript: readonly Line[],
  assetPath: (id: string) => string | undefined,
): { path: string; text: string }[] {
  const clips = new Map<string, VideoSegmentPayload[]>();
  for (const event of events) {
    if (event.type !== 'video-segment') continue;
    const { assetId } = event.payload;
    const path = assetId && assetPath(assetId);
    if (!path?.startsWith('video/') || !path.endsWith('.webm')) continue;
    const takes = clips.get(path) ?? [];
    takes.push(event.payload);
    clips.set(path, takes);
  }
  if (!clips.size) return [];

  const render = captionsFor(transcript);
  const files: { path: string; text: string }[] = [];
  for (const [path, takes] of clips) {
    for (const [index, clip] of takes.entries()) {
      const text = render(clip);
      if (!text) continue;
      // Identical video bytes can be shared by takes with different narration.
      const suffix = takes.length > 1 ? `.take-${index + 1}.vtt` : '.vtt';
      files.push({ path: path.replace(/\.webm$/, suffix), text });
    }
  }
  return files;
}
