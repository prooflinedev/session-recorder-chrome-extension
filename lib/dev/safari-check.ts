/**
 * Real-Safari check (development builds only).
 *
 * Built in only when `WXT_SR_SAFARI_CHECK=true` (scripts/safari/safari-check.mjs
 * builds and runs it); release builds refuse the flag. A test page opened with
 * `#sr-check` gets recorded end to end with no clicks: the content script starts
 * a session on its own tab, the page performs its scripted actions, the session
 * stops, and the recorded events go back to the local check server, which
 * compares them with what should have been captured.
 */

import type { SessionEvent } from '@/lib/session/types';

export const SAFARI_CHECK = import.meta.env.WXT_SR_SAFARI_CHECK === 'true';
export const CHECK_HASH = '#sr-check';
/** The only page that may drive a check: the local fixture safari-check.mjs serves. */
export const CHECK_ORIGIN = 'http://127.0.0.1:18795';
export const CHECK_PATH = '/check.html';

/** Whether a URL is the check fixture (top frame, local server, fixed path). */
export function isCheckPage(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.origin === CHECK_ORIGIN && u.pathname === CHECK_PATH;
  } catch {
    return false;
  }
}

export type CheckOp = 'start' | 'stop' | 'summary' | 'count';

/** A compact, comparable view of a recorded event. */
export function summarizeEvent(e: SessionEvent): Record<string, unknown> {
  const p = e.payload as unknown as Record<string, unknown>;
  const pick = (...keys: string[]) => Object.fromEntries(keys.filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));
  switch (e.type) {
    case 'net-request': {
      const body = (b: unknown) => (b as { text?: string } | undefined)?.text;
      return { type: e.type, ...pick('method', 'url', 'status', 'failed', 'resourceType'), requestBody: body(p.requestBody), responseBody: body(p.responseBody) };
    }
    case 'console':
      return { type: e.type, ...pick('level', 'text', 'source') };
    case 'error':
      return { type: e.type, ...pick('origin', 'message') };
    case 'nav':
    case 'spa-route':
      return { type: e.type, ...pick('url', 'method') };
    case 'session-note':
      return { type: e.type, ...pick('kind', 'text') };
    default:
      return { type: e.type };
  }
}

type Send = (op: CheckOp) => Promise<{ ok?: boolean; error?: string; events?: unknown[]; sessions?: number }>;

/** Content-script side: drive one recording of this page. */
export async function runSafariCheck(send: Send): Promise<void> {
  if (!isCheckPage(location.href)) return;
  const report = (data: unknown) =>
    fetch(`${CHECK_ORIGIN}/__sr_check`, { method: 'POST', body: JSON.stringify(data) }).catch(() => {});
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  try {
    if (document.readyState === 'loading') await new Promise((r) => addEventListener('DOMContentLoaded', r, { once: true }));
    // Recordings kept from earlier runs (each run reinstalls the extension).
    const storedBefore = (await send('count')).sessions;
    const started = await send('start');
    if (!started.ok) throw new Error(`start failed: ${started.error ?? 'unknown'}`);
    await sleep(1500);
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('page actions timed out')), 30_000);
      addEventListener('message', (e) => {
        if ((e.data as { srCheck?: string })?.srCheck === 'done') {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    window.postMessage({ srCheck: 'go' }, '*');
    await done;
    await sleep(2500);
    await send('stop');
    await sleep(1000);
    const summary = await send('summary');
    await report({ ok: true, events: summary.events ?? [], storedBefore });
  } catch (e) {
    await report({ ok: false, error: String((e as Error)?.message ?? e) });
  }
}
