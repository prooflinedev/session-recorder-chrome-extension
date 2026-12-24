/**
 * Drives the installed Google Chrome, not Playwright's Chromium.
 *
 * Real Chrome behaves differently from the bundled Chromium (Chrome 159 crashed
 * on saving a replay; tab video only works there with a user click). Branded
 * Chrome ignores --load-extension, so the extension is loaded over the
 * DevTools pipe. Chrome runs headless with a throwaway profile; the user's own
 * Chrome and profile are not touched. Skipped where Chrome is not installed.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { expect, EXT_PATH } from './support';

export const CHROME =
  process.env.CHROME_PATH ??
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : process.platform === 'win32'
      ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
      : '/usr/bin/google-chrome');

/** Chrome derives an unpacked extension's id from its folder path. */
export const extensionId = [...createHash('sha256').update(EXT_PATH).digest('hex').slice(0, 32)]
  .map((c) => String.fromCharCode(97 + parseInt(c, 16)))
  .join('');

type Reply = { id?: number; result?: unknown; error?: { message: string } };

export class Chrome {
  private process: ChildProcess;
  private profile = mkdtempSync(path.join(tmpdir(), 'recorder-real-chrome-'));
  private waiting = new Map<number, (reply: Reply) => void>();
  private nextId = 0;
  exited: string | undefined;

  /**
   * `window`: viewport size as "width,height". `scale`: device pixel ratio.
   * `toolbarClick`: as if the user had clicked the extension's toolbar icon on
   * every tab, which is what makes Chrome allow tab capture. Off by default:
   * recording must work without it.
   */
  constructor({ window = '1280,800', scale, toolbarClick = false }: { window?: string; scale?: number; toolbarClick?: boolean } = {}) {
    this.process = spawn(
      CHROME,
      [
        '--headless=new',
        `--user-data-dir=${this.profile}`,
        '--remote-debugging-pipe',
        '--enable-unsafe-extension-debugging',
        ...(toolbarClick ? [`--allowlisted-extension-id=${extensionId}`] : []),
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-sync',
        // Lets a page move the mouse the way a hand does: `Input` commands do not tell a page that the pointer is over a frame of another site.
        '--enable-gpu-benchmarking',
        `--window-size=${window}`,
        // Hosts with plain http that are not this computer, for pages that tests serve themselves.
        '--host-resolver-rules=MAP *.test 127.0.0.1',
        // A screen big enough for tests that make the window wider.
        '--screen-info={0,0 3840x2160}',
        ...(scale ? [`--force-device-scale-factor=${scale}`] : []),
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
    );
    this.process.on('exit', (code, signal) => {
      this.exited = `Chrome exited (code ${code}, signal ${signal})`;
      for (const settle of this.waiting.values()) settle({ error: { message: this.exited } });
      this.waiting.clear();
    });
    let buffer = '';
    (this.process.stdio[4] as Readable).on('data', (data: Buffer) => {
      buffer += data;
      for (let end; (end = buffer.indexOf('\0')) >= 0; buffer = buffer.slice(end + 1)) {
        const reply = JSON.parse(buffer.slice(0, end)) as Reply;
        if (reply.id === undefined) continue;
        this.waiting.get(reply.id)?.(reply);
        this.waiting.delete(reply.id);
      }
    });
    (this.process.stdio[3] as Writable).on('error', () => {});
  }

  send<T = Record<string, unknown>>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    if (this.exited) return Promise.reject(new Error(this.exited));
    return new Promise<T>((resolve, reject) => {
      const id = ++this.nextId;
      this.waiting.set(id, (reply) =>
        reply.error ? reject(new Error(`${method}: ${reply.error.message}`)) : resolve(reply.result as T),
      );
      (this.process.stdio[3] as Writable).write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  /** Runs an expression in a target and returns its JSON value. */
  async evaluate<T>(sessionId: string, expression: string): Promise<T> {
    const { result, exceptionDetails } = await this.send<{
      result: { value: T };
      exceptionDetails?: { exception?: { description?: string } };
    }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'Evaluation failed');
    return result.value;
  }

  async attach(match: (target: { type: string; url: string }) => boolean): Promise<string> {
    for (let attempt = 0; attempt < 50; attempt++) {
      const { targetInfos } = await this.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>(
        'Target.getTargets',
      );
      const target = targetInfos.find(match);
      if (target) {
        const { sessionId } = await this.send<{ sessionId: string }>('Target.attachToTarget', {
          targetId: target.targetId,
          flatten: true,
        });
        return sessionId;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('Target did not appear');
  }

  /** Process id of the browser, to measure the CPU time of it and its helpers. */
  get pid(): number | undefined {
    return this.process.pid;
  }

  async close(): Promise<void> {
    if (!this.exited) {
      this.process.kill();
      await new Promise((resolve) => this.process.once('exit', resolve));
    }
    rmSync(this.profile, { recursive: true, force: true });
  }
}

/**
 * Runs in the service worker: Chrome refuses live pictures of tabs until
 * `__allowLivePictures()`, so recording has to do without them.
 */
export const REFUSE_LIVE_PICTURES = `(() => {
  const send = chrome.debugger.sendCommand.bind(chrome.debugger);
  Object.assign(chrome.debugger, {
    sendCommand: (target, method, ...rest) => send(target, method === 'Page.startScreencast' ? 'Page.refused' : method, ...rest),
  });
  globalThis.__allowLivePictures = () => { Object.assign(chrome.debugger, { sendCommand: send }); };
})()`;

/** Loads the extension and returns a way to send it requests through its test hook. */
export async function loadExtension(chrome: Chrome) {
  await chrome.send('Extensions.loadUnpacked', { path: EXT_PATH });
  const worker = await chrome.attach((t) => t.type === 'service_worker' && t.url.includes(extensionId));
  // The worker target can exist before its extension APIs and test hook are ready.
  await expect.poll(() => chrome.evaluate(worker, 'typeof globalThis.__srTest')).toBe('function');
  const request = <T>(message: object) =>
    chrome.evaluate<T>(worker, `globalThis.__srTest(${JSON.stringify(message)})`);
  /** Opens a page in a new active tab and returns its tab id. */
  const openTab = async (url: string) => {
    await chrome.send('Target.createTarget', { url });
    return chrome.evaluate<number>(
      worker,
      `(async () => {
        for (;;) {
          const tab = (await chrome.tabs.query({})).find((t) => t.url === ${JSON.stringify(url)} && t.status === 'complete');
          if (tab) { await chrome.tabs.update(tab.id, { active: true }); return tab.id; }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      })()`,
    );
  };
  /** Bytes of a saved session's video, base64. */
  const storedVideo = (sessionId: string) =>
    chrome.evaluate<string>(
      worker,
      `new Promise((resolve, reject) => {
        const open = indexedDB.open('session-recorder');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const all = open.result.transaction('assets').objectStore('assets').getAll();
          all.onsuccess = async () => {
            const asset = all.result.find((a) => a.sessionId === ${JSON.stringify(sessionId)} && a.kind === 'video');
            if (!asset) return resolve('');
            const bytes = new Uint8Array(await asset.blob.arrayBuffer());
            let text = '';
            for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
            resolve(btoa(text));
          };
        };
      })`,
    );
  return { worker, request, openTab, storedVideo };
}
