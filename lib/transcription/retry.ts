import type { VoiceSegmentPayload } from '@/lib/session/types';
import { ProoflineAiCancelledError, ProoflineAiFailedError } from '@/lib/proofline/ai';
import { isProoflineUnavailable } from '@/lib/proofline/client';

/** Shown on a segment while Proofline can't be reached (Timeline shows 40 chars). */
export const WAITING_FOR_PROOFLINE = 'Proofline unreachable; retrying later';

/** Only an explicit retry of a confirmed terminal operation can spend again. */
export function prepareTranscriptionRetry(
  payload: VoiceSegmentPayload,
): VoiceSegmentPayload {
  if (!payload.transcriptionTerminalFailure) return payload;
  return {
    ...payload,
    transcriptionGeneration: (payload.transcriptionGeneration ?? 0) + 1,
    transcriptionRequest: undefined,
    transcriptionTerminalFailure: undefined,
    transcriptionError: undefined,
  };
}
export function transcriptionFailure(
  payload: VoiceSegmentPayload,
  error: unknown,
): VoiceSegmentPayload {
  if (isProoflineUnavailable(error)) {
    // Not a failure of this segment: it is retried once Proofline answers,
    // with the same request id, so it is never charged twice.
    return { ...payload, transcriptionError: WAITING_FOR_PROOFLINE, transcriptionTerminalFailure: false, transcriptionWaiting: true };
  }
  return {
    ...payload,
    transcriptionError:
      error instanceof Error ? error.message : 'Transcription failed.',
    transcriptionTerminalFailure:
      error instanceof ProoflineAiFailedError ||
      error instanceof ProoflineAiCancelledError,
    transcriptionWaiting: undefined,
  };
}
export async function transcriptionRequestId(
  sessionId: string,
  eventId: string,
  generation = 0,
): Promise<string> {
  const identity = `${sessionId}/${eventId}/transcription${generation ? `/${generation}` : ''}`;
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity)),
  );
  const hex = [...digest.slice(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
}
