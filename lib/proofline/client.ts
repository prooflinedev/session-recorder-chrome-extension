import {
  PROOFLINE_ORIGIN,
  requireConnection,
  type ProoflineSettings,
} from './settings';

export class ProoflineError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

// ----------------------------------------------------------------------------
// Outages. When proofline.sh can't be reached (no response, timeout, or a
// gateway error), every call fails with one clear, recognizable error, and
// calls made in the next COOLDOWN_MS fail at once instead of each waiting out
// a timeout. Recording, Stop and local export never depend on Proofline.
// ----------------------------------------------------------------------------

export const PROOFLINE_UNAVAILABLE = 'proofline_unavailable';
export const PROOFLINE_UNAVAILABLE_MESSAGE =
  'Proofline is unreachable right now. Your recording is saved locally; try again later.';
/** A single HTTP request; uploads get longer. AI jobs poll with many short ones. */
const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const COOLDOWN_MS = 30_000;
let unavailableUntil = 0;

/** Proofline failed to answer recently; automatic work should wait. */
export function prooflineRecentlyUnavailable(): boolean {
  return Date.now() < unavailableUntil;
}

export function isProoflineUnavailable(error: unknown): boolean {
  return error instanceof ProoflineError && error.code === PROOFLINE_UNAVAILABLE;
}

export function prooflineUnavailableError(): ProoflineError {
  return new ProoflineError(PROOFLINE_UNAVAILABLE_MESSAGE, 0, PROOFLINE_UNAVAILABLE);
}

function markUnavailable(): ProoflineError {
  unavailableUntil = Date.now() + COOLDOWN_MS;
  return prooflineUnavailableError();
}

/** Tests: forget a recorded outage. */
export function resetProoflineAvailability(): void {
  unavailableUntil = 0;
}

/**
 * fetch() to proofline.sh with a timeout, turning a missing answer (network
 * error, timeout, 502/503/504 from the gateway) into PROOFLINE_UNAVAILABLE.
 * A cancel by the caller still rejects with the caller's own reason. With
 * `force`, the request is sent even during the cooldown (sign-in polling).
 */
export async function prooflineFetch(
  url: string,
  init: RequestInit,
  { timeoutMs = REQUEST_TIMEOUT_MS, force = false, gatewayErrors = true }: { timeoutMs?: number; force?: boolean; gatewayErrors?: boolean } = {},
): Promise<Response> {
  init.signal?.throwIfAborted();
  if (!force && prooflineRecentlyUnavailable()) throw prooflineUnavailableError();
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      signal: init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw markUnavailable();
  }
  if (gatewayErrors && [502, 503, 504].includes(response.status)) throw markUnavailable();
  unavailableUntil = 0;
  return response;
}

export async function prooflineRequest<T>(
  settings: ProoflineSettings,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const connection = requireConnection(settings);
  const attachments = /^\/reports\/[^/]+\/attachments$/.test(path);
  // Attachments travel as JSON with base64 data (up to ~33 MB), so they need
  // the upload timeout too.
  const upload = attachments || (init.body != null && typeof init.body !== 'string');
  const response = await prooflineFetch(
    `${PROOFLINE_ORIGIN}/api/v1/organizations/${encodeURIComponent(connection.organizationId)}/recorder${path}`,
    {
      ...init,
      headers: {
        ...(typeof init.body === 'string'
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...init.headers,
        Authorization: `Bearer ${connection.accessToken}`,
      },
      credentials: 'omit',
      redirect: 'error',
    },
    // Report storage has its own 503 message below.
    { timeoutMs: upload ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS, gatewayErrors: !attachments },
  );
  if (!response.ok) {
    const code = response.status === 402 ? 'recorder_credits_exhausted' : undefined;
    let message =
      response.status === 402
        ? 'Your Proofline workspace has no credits available. Top up in Proofline or switch to personal API keys in Settings → Proofline.'
        : response.status === 401
          ? 'Reconnect to Proofline in Settings → Proofline.'
          : response.status === 403
            ? 'Your Proofline account does not have access to this workspace, repository or report.'
            : response.status === 503 && /^\/reports\/[^/]+\/attachments$/.test(path)
              ? 'Proofline report storage is unavailable. Your recording is saved locally. Try Resume upload later.'
              : response.status === 413
                ? 'This upload exceeds the report or workspace storage limit. Free up storage or use Cloudflare.'
                : `Proofline could not complete the request (${response.status}). Try again or check your Proofline settings.`;
    if (response.status === 409) {
      const problem = await response.json().catch(() => undefined);
      if (typeof problem?.detail === 'string' && problem.detail.trim())
        message = problem.detail;
    }
    throw new ProoflineError(message, response.status, code);
  }
  if (response.status === 204) return undefined as T;
  try {
    return (await response.json()) as T;
  } catch {
    // A proxy's error page instead of Proofline's JSON.
    throw markUnavailable();
  }
}
export function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const finish = () => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    const cancel = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Cancelled', 'AbortError'));
    };
    signal?.addEventListener('abort', cancel, { once: true });
  });
}
