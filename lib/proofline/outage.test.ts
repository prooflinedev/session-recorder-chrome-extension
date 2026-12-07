import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROOFLINE_UNAVAILABLE,
  ProoflineError,
  isProoflineUnavailable,
  prooflineRecentlyUnavailable,
  prooflineRequest,
  resetProoflineAvailability,
} from './client';
import { finishProoflineSignIn } from './auth';
import { defaultProoflineSettings, type ProoflineSettings } from './settings';
import { transcriptionFailure, WAITING_FOR_PROOFLINE } from '@/lib/transcription/retry';

const org = '10000000-0000-4000-8000-000000000001';
const settings = (): ProoflineSettings => ({
  ...defaultProoflineSettings(),
  aiMode: 'proofline',
  connection: { accessToken: 't', organizationId: org, expiresAt: Date.now() + 60_000 } as ProoflineSettings['connection'],
});

/** A fetch that never answers, like proofline.sh during the outage. */
const hang = vi.fn(
  (_url: string, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    }),
);

beforeEach(() => {
  resetProoflineAvailability();
  hang.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Proofline outages', () => {
  it('turns a request that never answers into one clear error after 30 s', async () => {
    // AbortSignal.timeout runs on real time: hand out a signal the test fires.
    const timeout = new AbortController();
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    vi.stubGlobal('fetch', hang);
    const pending = prooflineRequest(settings(), '/account').catch((e: unknown) => e);
    expect(spy).toHaveBeenCalledWith(30_000);
    timeout.abort(new DOMException('signal timed out', 'TimeoutError'));
    const error = await pending;
    spy.mockRestore();
    expect(isProoflineUnavailable(error)).toBe(true);
    expect((error as Error).message).toMatch(/unreachable.*saved locally/);
  });

  it('gives attachment uploads the upload timeout, though their body is JSON text', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
    await prooflineRequest(settings(), '/reports/r1/attachments', { method: 'POST', body: '{"data_base64":"AAAA"}' });
    expect(spy).toHaveBeenLastCalledWith(120_000);
    await prooflineRequest(settings(), '/account');
    expect(spy).toHaveBeenLastCalledWith(30_000);
    spy.mockRestore();
  });

  it('fails at once during the cooldown, then tries again', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('Load failed');
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(prooflineRequest(settings(), '/account')).rejects.toMatchObject({ code: PROOFLINE_UNAVAILABLE });
    expect(prooflineRecentlyUnavailable()).toBe(true);
    await expect(prooflineRequest(settings(), '/account')).rejects.toMatchObject({ code: PROOFLINE_UNAVAILABLE });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resetProoflineAvailability();
    fetchMock.mockImplementationOnce(async () => Response.json({ ok: true }) as never);
    await expect(prooflineRequest(settings(), '/account')).resolves.toEqual({ ok: true });
    expect(prooflineRecentlyUnavailable()).toBe(false);
  });

  it('treats gateway errors and non-JSON answers as an outage, but keeps report storage 503 specific', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>Bad gateway</html>', { status: 502 })));
    await expect(prooflineRequest(settings(), '/account')).rejects.toMatchObject({ code: PROOFLINE_UNAVAILABLE });
    resetProoflineAvailability();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>ok?</html>', { status: 200 })));
    await expect(prooflineRequest(settings(), '/account')).rejects.toMatchObject({ code: PROOFLINE_UNAVAILABLE });
    resetProoflineAvailability();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })));
    const error = await prooflineRequest(settings(), '/reports/r1/attachments', { method: 'POST', body: '{}' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProoflineError);
    expect((error as Error).message).toContain('report storage is unavailable');
  });

  it('keeps a cancel by the user as a cancel', async () => {
    vi.stubGlobal('fetch', hang);
    const controller = new AbortController();
    const pending = prooflineRequest(settings(), '/account', { signal: controller.signal });
    controller.abort(new DOMException('Cancelled', 'AbortError'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(prooflineRecentlyUnavailable()).toBe(false);
  });

  it('keeps polling sign-in through a brief outage', async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/auth/device/token')) {
          calls++;
          if (calls === 1) throw new TypeError('Load failed');
          return Response.json({ access_token: 'a', organization_id: org, expires_in: 3600 });
        }
        return Response.json({ user: { id: 'u' } });
      }),
    );
    const done = finishProoflineSignIn(
      { device_code: 'd', user_code: 'U', verification_uri_complete: 'https://proofline.sh/auth/device', expires_in: 600, interval: 5 },
      defaultProoflineSettings(),
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(11_000);
    await expect(done).resolves.toMatchObject({ accessToken: 'a', organizationId: org });
    expect(calls).toBe(2);
  });

  it('reports an outage, not an expired sign-in, when Proofline stays unreachable', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Load failed');
    }));
    const done = finishProoflineSignIn(
      { device_code: 'd', user_code: 'U', verification_uri_complete: 'https://proofline.sh/auth/device', expires_in: 30, interval: 5 },
      defaultProoflineSettings(),
      new AbortController().signal,
    ).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(isProoflineUnavailable(await done)).toBe(true);
  });

  it('marks a segment as waiting for Proofline rather than failed', () => {
    const p = transcriptionFailure({ tStart: 0, tEnd: 1, transcript: null }, new ProoflineError('x', 0, PROOFLINE_UNAVAILABLE));
    expect(p).toMatchObject({ transcriptionWaiting: true, transcriptionError: WAITING_FOR_PROOFLINE, transcriptionTerminalFailure: false });
    expect(WAITING_FOR_PROOFLINE.length).toBeLessThanOrEqual(40);
    const q = transcriptionFailure(p, new Error('Bad audio'));
    expect(q.transcriptionWaiting).toBeUndefined();
  });
});
