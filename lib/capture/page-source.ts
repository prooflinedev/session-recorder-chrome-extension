/**
 * Deep capture from the main-world page hook, for browsers without
 * `chrome.debugger` (Safari).
 *
 * Turns `PageRecord`s into the CDP-shaped events `NetworkCapturer` and
 * `ConsoleCapturer` already parse, so their assembly, truncation and redaction
 * logic is shared with Chrome. `Network.getResponseBody` is answered from the
 * body the hook read. Screenshots come from `tabs.captureVisibleTab`, which only
 * sees a tab while it is the active tab of its window.
 */

import type { PageCallFrame, PageRecord, PageRemoteObject } from './page-protocol';
import type { CaptureSource, CdpEventHandler, DetachHandler } from './source';

/** Bodies kept for `Network.getResponseBody`, dropped once read or on detach. */
const BODY_KEEP_MS = 60_000;
/** Chrome allows two captureVisibleTab calls a second; stay under that everywhere. */
const MIN_CAPTURE_GAP_MS = 550;
const CAPTURE_TIMEOUT_MS = 5_000;

export interface PageCaptureDeps {
  /** Inject the hook into a tab already open when capture starts. */
  injectHook: (tabId: number) => Promise<void>;
  /** Register the hook for pages that load while capturing; undo when idle. */
  setRegistered: (on: boolean) => Promise<void>;
  /** Visible-tab JPEG as a data URL, for screenshots. */
  captureVisibleTab: (tabId: number, quality: number) => Promise<string>;
  /** Called for route records (`spa-route`) and window.open (`open`). */
  onPageNavigation?: (tabId: number, rec: Extract<PageRecord, { k: 'route' | 'open' }>) => void;
  /**
   * Field-level redaction (password, token…) of a logged object's JSON, as the
   * network capturer does for bodies. Applied before the console capturer,
   * which only redacts URLs, sees the text.
   */
  redactJson?: (json: string) => string;
}

/** A remote object as the text the console capturer would show. */
function describe(o: PageRemoteObject): string {
  if (o.description !== undefined) return o.description;
  if (typeof o.value === 'string') return o.value;
  if (o.value !== undefined) return JSON.stringify(o.value);
  return o.type;
}

const stackTrace = (frames: PageCallFrame[] | undefined) => (frames?.length ? { callFrames: frames } : undefined);

export class PageCaptureSource implements CaptureSource {
  private readonly attached = new Set<number>();
  private readonly eventHandlers: CdpEventHandler[] = [];
  private readonly detachHandlers: DetachHandler[] = [];
  private readonly bodies = new Map<string, { body: string; at: number }>();
  /**
   * Requests and sockets whose start this source saw, per tab. A response for
   * anything else (in flight before capture attached, or before a restart) is
   * dropped instead of becoming an entry with no URL.
   */
  private readonly known = new Map<number, Set<string>>();
  private captureChain: Promise<unknown> = Promise.resolve();
  private registration: Promise<void> = Promise.resolve();
  private lastCapture = 0;
  /** Bumped when a tab detaches or the session pauses, so screenshots queued before that are dropped. */
  private readonly generation = new Map<number, number>();

  constructor(private readonly deps: PageCaptureDeps) {}

  /**
   * Start capture on a tab. The hook stays registered (pages the tab loads
   * later are captured) even when injecting into the current page fails, for
   * instance because Safari hasn't been allowed on that site; that failure is
   * thrown so the session records it instead of claiming capture worked.
   */
  async attach(tabId: number): Promise<void> {
    if (this.attached.has(tabId)) return;
    this.attached.add(tabId);
    let registerError: unknown;
    try {
      await this.syncRegistration();
    } catch (e) {
      registerError = e;
    }
    try {
      await this.deps.injectHook(tabId);
    } catch (e) {
      const why = (e as Error)?.message ?? String(e);
      throw new Error(
        registerError === undefined
          ? `network and console capture could not start on the current page (${why}); pages this tab loads later are captured`
          : `network and console capture could not start (${why})`,
      );
    }
    if (registerError !== undefined) {
      const why = (registerError as Error)?.message ?? String(registerError);
      throw new Error(`network and console capture covers the current page only and stops when this tab loads another page (${why})`);
    }
  }

  async detach(tabId: number): Promise<void> {
    if (!this.attached.delete(tabId)) return;
    this.generation.set(tabId, (this.generation.get(tabId) ?? 0) + 1);
    this.known.delete(tabId);
    for (const key of [...this.bodies.keys()]) if (key.startsWith(`${tabId}:`)) this.bodies.delete(key);
    await this.syncRegistration().catch(() => {});
  }

  /**
   * Make the hook's registration match whether any tab is attached. Calls run
   * one at a time and read `attached` when they run, so a detach of the last
   * tab racing an attach of the next can't leave the hook unregistered.
   */
  private syncRegistration(): Promise<void> {
    // The chain survives a failure; the caller that asked still gets the error.
    const run = this.registration.then(() => this.deps.setRegistered(this.attached.size > 0));
    this.registration = run.catch(() => {});
    return run;
  }

  isAttached(tabId: number): boolean {
    return this.attached.has(tabId);
  }

  attachedTabs(): number[] {
    return [...this.attached];
  }

  async send<T = Record<string, unknown>>(tabId: number, method: string, params?: object): Promise<T> {
    if (method === 'Network.getResponseBody') {
      const id = String((params as { requestId?: unknown } | undefined)?.requestId ?? '');
      const key = `${tabId}:${id}`;
      const hit = this.bodies.get(key);
      this.bodies.delete(key);
      if (!hit) throw new Error('No resource with given identifier found');
      return { body: hit.body, base64Encoded: false } as T;
    }
    throw new Error(`${method} is not available without the debugger`);
  }

  captureScreenshot(tabId: number, quality: number): Promise<{ data: string }> {
    const gen = this.generation.get(tabId) ?? 0;
    // A shot requested for one capture of a tab never lands in a later one:
    // it is dropped if the tab detached while it waited or was being taken.
    const current = () => this.attached.has(tabId) && (this.generation.get(tabId) ?? 0) === gen;
    const run = async (): Promise<{ data: string }> => {
      if (!current()) throw new Error('Capture stopped before the screenshot');
      const wait = this.lastCapture + MIN_CAPTURE_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      if (!current()) throw new Error('Capture stopped before the screenshot');
      this.lastCapture = Date.now();
      const url = await Promise.race([
        this.deps.captureVisibleTab(tabId, quality),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Screenshot timed out')), CAPTURE_TIMEOUT_MS)),
      ]);
      if (!current()) throw new Error('Capture stopped during the screenshot');
      const comma = url.indexOf(',');
      return { data: comma >= 0 ? url.slice(comma + 1) : url };
    };
    const next = this.captureChain.then(run, run);
    this.captureChain = next.catch(() => {});
    return next;
  }

  onEvent(h: CdpEventHandler): void {
    this.eventHandlers.push(h);
  }

  onDetach(h: DetachHandler): void {
    this.detachHandlers.push(h);
  }

  /** The tab closed or navigated somewhere the hook can't run. */
  lost(tabId: number, reason: string): void {
    if (!this.attached.has(tabId)) return;
    void this.detach(tabId);
    for (const h of this.detachHandlers) h(tabId, reason);
  }

  /** Pause: screenshots requested so far are dropped; later ones are taken. */
  dropQueuedScreenshots(): void {
    for (const tabId of this.attached) this.generation.set(tabId, (this.generation.get(tabId) ?? 0) + 1);
  }

  /** Remove a hook registration left behind when nothing is being captured. */
  async clearIfIdle(): Promise<void> {
    if (this.attached.size === 0) await this.syncRegistration().catch(() => {});
  }

  dispose(): void {
    const tabs = [...this.attached];
    this.attached.clear();
    this.bodies.clear();
    this.known.clear();
    this.eventHandlers.length = 0;
    this.detachHandlers.length = 0;
    if (tabs.length) void this.syncRegistration().catch(() => {});
  }

  /** Records relayed from a tab's page hook. Ignored for tabs not attached. */
  ingest(tabId: number, records: PageRecord[], frameId = 0): void {
    if (!this.attached.has(tabId)) return;
    this.pruneBodies();
    for (const rec of records) {
      try {
        // Only the top frame's history is the tab's route.
        if (rec.k === 'route' && frameId !== 0) continue;
        if (!this.track(tabId, rec)) continue;
        this.translate(tabId, rec);
      } catch {
        /* one bad record must not drop the batch */
      }
    }
  }

  /** Whether a record belongs to a request this source saw start. */
  private track(tabId: number, rec: PageRecord): boolean {
    let ids = this.known.get(tabId);
    if (!ids) this.known.set(tabId, (ids = new Set()));
    switch (rec.k) {
      case 'req':
      case 'ws-open':
        ids.add(rec.id);
        return true;
      case 'res':
      case 'fail':
      case 'ws-close':
        return ids.delete(rec.id);
      case 'ws-frame':
        return ids.has(rec.id);
      default:
        return true;
    }
  }

  /** Redact a logged object's fields; one that can't be redacted shows no values. */
  private redactArg(a: PageRemoteObject): PageRemoteObject {
    if (!a.json || a.description === undefined) return a;
    const { json: _json, ...rest } = a;
    if (!this.deps.redactJson) return rest;
    try {
      return { ...rest, description: this.deps.redactJson(a.description) };
    } catch {
      return { ...rest, description: a.subtype === 'array' ? 'Array' : 'Object' };
    }
  }

  private fire(tabId: number, method: string, params: Record<string, unknown>): void {
    for (const h of this.eventHandlers) h(tabId, method, params);
  }

  private pruneBodies(): void {
    const cutoff = Date.now() - BODY_KEEP_MS;
    for (const [k, v] of this.bodies) if (v.at < cutoff) this.bodies.delete(k);
  }

  private translate(tabId: number, rec: PageRecord): void {
    const ts = (t: number) => t / 1000;
    switch (rec.k) {
      case 'req': {
        const request: Record<string, unknown> = { method: rec.method, url: rec.url, headers: rec.headers };
        if (rec.body !== undefined) request.postData = rec.body;
        this.fire(tabId, 'Network.requestWillBeSent', {
          requestId: rec.id,
          request,
          initiator: { type: 'script' },
          type: rec.type,
          wallTime: ts(rec.t),
          timestamp: ts(rec.t),
        });
        return;
      }
      case 'res': {
        this.fire(tabId, 'Network.responseReceived', {
          requestId: rec.id,
          hasExtraInfo: false,
          response: { status: rec.status, statusText: rec.statusText, headers: rec.headers, mimeType: rec.mime },
        });
        if (rec.body !== undefined) this.bodies.set(`${tabId}:${rec.id}`, { body: rec.body, at: Date.now() });
        this.fire(tabId, 'Network.loadingFinished', { requestId: rec.id, timestamp: ts(rec.t) });
        return;
      }
      case 'fail':
        this.fire(tabId, 'Network.loadingFailed', { requestId: rec.id, errorText: rec.error, timestamp: ts(rec.t) });
        return;
      case 'ws-open':
        this.fire(tabId, 'Network.webSocketCreated', { requestId: rec.id, url: rec.url, initiator: { type: 'script' } });
        return;
      case 'ws-frame':
        this.fire(tabId, rec.dir === 'sent' ? 'Network.webSocketFrameSent' : 'Network.webSocketFrameReceived', {
          requestId: rec.id,
          timestamp: ts(rec.t),
          response: { opcode: rec.opcode, payloadData: rec.data },
        });
        return;
      case 'ws-close':
        this.fire(tabId, 'Network.webSocketClosed', { requestId: rec.id, timestamp: ts(rec.t) });
        return;
      case 'console':
        this.fire(tabId, 'Runtime.consoleAPICalled', {
          type: rec.level,
          args: rec.args.map((a) => this.redactArg(a)),
          timestamp: rec.t,
          ...(stackTrace(rec.stack) ? { stackTrace: stackTrace(rec.stack) } : {}),
        });
        return;
      case 'exception':
        this.fire(tabId, 'Runtime.exceptionThrown', {
          timestamp: rec.t,
          exceptionDetails: {
            text: rec.reason ? `${rec.message} ${describe(this.redactArg(rec.reason))}` : rec.message,
            ...(rec.description
              ? { exception: { type: 'object', subtype: 'error', description: rec.description } }
              : {}),
            ...(stackTrace(rec.stack) ? { stackTrace: stackTrace(rec.stack) } : {}),
          },
        });
        return;
      case 'route':
      case 'open':
        this.deps.onPageNavigation?.(tabId, rec);
        return;
    }
  }
}
