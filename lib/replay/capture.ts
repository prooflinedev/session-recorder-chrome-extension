import { ConsoleCapturer } from '../capture/console';
import { redactUrl, redactUrlsInText } from '../capture/redaction';
import type { CaptureSettings, NetRequestPayload, RawEvent } from '../session/types';
import { newId } from '../util/ids';
import { ReplayBuffer, REPLAY_WINDOW_MS } from './buffer';
import { MAX_URL_LENGTH } from './tab-history';

/** Metadata-only network capture. No headers, bodies, sockets or remote objects are retained. */
export class ReplayCapture {
  private readonly console: ConsoleCapturer;
  private readonly requests = new Map<string, { at: number; key: string; payload: NetRequestPayload }>();
  constructor(public tabId: number, readonly settings: CaptureSettings, readonly buffer = new ReplayBuffer()) {
    this.console = new ConsoleCapturer((raw) => this.add(raw), () => settings);
  }
  /** An event with a key takes the place of the one before with that key. */
  add(raw: RawEvent, key?: string): void {
    if (raw.tabId !== this.tabId) return;
    if (raw.type === 'nav' || raw.type === 'spa-route') {
      const payload = raw.payload as { url: string };
      raw = { ...raw, payload: { ...payload, url: redactUrl(payload.url, this.settings.customRedaction).slice(0, MAX_URL_LENGTH) } } as RawEvent;
    }
    this.buffer.add(raw, Date.now(), key);
  }
  prune(now = Date.now()): void {
    this.buffer.prune(now);
    for (const [id, request] of this.requests) {
      if (request.at < now - REPLAY_WINDOW_MS) this.requests.delete(id);
    }
  }
  handle(method: string, params: Record<string, unknown>): void {
    const now = Date.now();
    this.prune(now);
    if (!method.startsWith('Network.')) {
      this.console.handle(this.tabId, method, params);
      return;
    }
    const id = String(params.requestId ?? '');
    if (method === 'Network.requestWillBeSent') {
      const request = params.request as { url?: string; method?: string } | undefined;
      if (!request?.url) return;
      const payload: NetRequestPayload = { requestId: id, method: (request.method ?? 'GET').slice(0, 32),
        url: redactUrl(request.url.slice(0, 8192), this.settings.customRedaction),
        requestHeaders: [], responseHeaders: [], timing: { startedAt: now } };
      // The next step of a redirect has the id of the one before, and brings the answer to it.
      const before = this.requests.get(id), redirect = params.redirectResponse as { status?: number } | undefined;
      if (before && redirect) this.add({ type: 'net-request', tabId: this.tabId, at: before.at, payload: { ...before.payload, status: redirect.status, failed: false } }, before.key);
      // Bound unfinished requests independently of the event buffer.
      if (this.requests.size >= 1000) this.requests.delete(this.requests.keys().next().value!);
      const key = newId();
      this.requests.set(id, { at: now, key, payload });
      this.add({ type: 'net-request', tabId: this.tabId, at: now, payload: { ...payload, unfinished: true } }, key);
    } else if (method === 'Network.responseReceived' || method === 'Network.loadingFailed') {
      const pending = this.requests.get(id);
      if (!pending) return;
      const response = params.response as { status?: number } | undefined;
      const payload = { ...pending.payload, status: response?.status ?? pending.payload.status,
        failed: method === 'Network.loadingFailed',
        failureReason: method === 'Network.loadingFailed' ? redactUrlsInText(String(params.errorText ?? 'Request failed').slice(0, 512), this.settings.customRedaction) : undefined };
      pending.payload = payload;
      this.add({ type: 'net-request', tabId: this.tabId, at: pending.at,
        payload: payload.failed ? payload : { ...payload, unfinished: true } }, pending.key);
      if (method === 'Network.loadingFailed') this.requests.delete(id);
    } else if (method === 'Network.loadingFinished') {
      const pending = this.requests.get(id);
      if (!pending) return;
      this.add({ type: 'net-request', tabId: this.tabId, at: pending.at, payload: pending.payload }, pending.key);
      this.requests.delete(id);
    }
  }
  /** Sanitize debugger events immediately, even while the tab is still attaching. */
  prepareTab(tabId: number): ReplayCapture {
    return new ReplayCapture(tabId, this.settings, new ReplayBuffer(1024 * 1024, 1000));
  }

  switchTab(arriving: ReplayCapture): void {
    this.flush();
    this.requests.clear();
    this.tabId = arriving.tabId;
    arriving.flush();
    const now = Date.now();
    arriving.prune(now);
    arriving.buffer.moveTo(this.buffer, now);
    for (const [id, request] of arriving.requests) this.requests.set(id, request);
    arriving.clear();
  }
  flush(): void { this.console.flush(); }
  clear(): void { this.console.reset(); this.requests.clear(); this.buffer.clear(); }
}
