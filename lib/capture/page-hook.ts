/**
 * The main-world page hook: wraps the page's fetch, XMLHttpRequest, WebSocket,
 * console, error reporting, history and window.open, and reports what happens
 * as `PageRecord`s. Used where the browser has no `chrome.debugger` (Safari).
 *
 * Runs inside the page's own JavaScript world, so it must never throw into page
 * code, never change what the page sees (return values, timing, errors), and must
 * keep its own copies of the built-ins it relies on before the page can replace
 * them. Bodies are only read while recording (`isOn`).
 *
 * Known limits, recorded in docs/safari.md: only fetch and XHR bodies are seen
 * (no images, scripts, documents, beacons or workers), cross-origin response
 * headers are limited to what CORS exposes, there are no redirect hops, and
 * frames without their own URL (srcdoc, about:blank) are not hooked.
 */

import {
  PAGE_BODY_CAP_CHARS,
  type PageCallFrame,
  type PageHeaders,
  type PageRecord,
  type PageRemoteObject,
} from './page-protocol';

type Emit = (rec: PageRecord) => void;

/** Responses whose bodies are read as text. Streams are never read. */
const TEXT_MIME =
  /^(text\/(?!event-stream)|application\/(json|[\w.+-]*\+json|xml|[\w.+-]*\+xml|javascript|ecmascript|x-www-form-urlencoded|graphql))/i;
/** Give up on a response body that hasn't finished after this long. */
const BODY_TIMEOUT_MS = 30_000;
/** Longest stringified console argument. */
const ARG_CAP = 4096;

const HOOK_FILE = /page-hook\.js|(chrome|safari-web|moz)-extension:/;

export function isTextMime(mime: string): boolean {
  return TEXT_MIME.test(mime);
}

/** Parse Chrome (`at fn (url:l:c)`) and Safari/Firefox (`fn@url:l:c`) stacks. */
export function parseStack(stack: string | undefined, skipHook = true): PageCallFrame[] {
  if (!stack) return [];
  const frames: PageCallFrame[] = [];
  for (const raw of stack.split('\n')) {
    const line = raw.trim();
    let m = /^at (?:(.*?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
    let fn: string | undefined;
    let url: string | undefined;
    let ln: string | undefined;
    let col: string | undefined;
    if (m) {
      [, fn, url, ln, col] = m;
    } else {
      m = /^(.*?)@(.+?):(\d+):(\d+)$/.exec(line);
      if (!m) continue;
      [, fn, url, ln, col] = m;
    }
    if (!url || (skipHook && HOOK_FILE.test(url))) continue;
    frames.push({
      functionName: fn ?? '',
      url,
      // CDP line and column numbers are 0-based.
      lineNumber: Math.max(0, Number(ln) - 1),
      columnNumber: Math.max(0, Number(col) - 1),
    });
  }
  return frames;
}

/** Describe a console argument as a CDP RemoteObject. */
export function toRemoteObject(v: unknown, stringify: (v: unknown) => string): PageRemoteObject {
  if (v === undefined) return { type: 'undefined' };
  if (v === null) return { type: 'object', subtype: 'null', value: null };
  const t = typeof v;
  if (t === 'string') return { type: 'string', value: (v as string).slice(0, ARG_CAP) };
  if (t === 'number' || t === 'boolean') return { type: t, value: v };
  if (t === 'bigint' || t === 'symbol') return { type: t, description: String(v) };
  if (t === 'function') return { type: 'function', description: `ƒ ${(v as { name?: string }).name || 'anonymous'}()` };
  if (v instanceof Error) {
    return { type: 'object', subtype: 'error', description: (v.stack && v.stack.includes(v.message) ? v.stack : `${v.name}: ${v.message}\n${v.stack ?? ''}`).slice(0, ARG_CAP) };
  }
  if (typeof Element !== 'undefined' && v instanceof Element) {
    const id = v.id ? `#${v.id}` : '';
    return { type: 'object', subtype: 'node', description: `${v.tagName.toLowerCase()}${id}` };
  }
  let text: string;
  try {
    text = stringify(v);
  } catch {
    text = Object.prototype.toString.call(v);
  }
  return { type: 'object', subtype: Array.isArray(v) ? 'array' : undefined, description: (text ?? String(v)).slice(0, ARG_CAP) };
}

/** `Headers` (or a header init) to a plain lower-cased record. */
function headersToRecord(h: HeadersInit | Headers | undefined | null): PageHeaders {
  const out: PageHeaders = {};
  if (!h) return out;
  try {
    if (typeof Headers !== 'undefined' && h instanceof Headers) {
      h.forEach((value, key) => (out[key.toLowerCase()] = value));
    } else if (Array.isArray(h)) {
      for (const [k, v] of h) out[String(k).toLowerCase()] = String(v);
    } else {
      for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = String(v);
    }
  } catch {
    /* unreadable header init */
  }
  return out;
}

/** `getAllResponseHeaders()` text to a record. */
export function parseRawHeaders(raw: string): PageHeaders {
  const out: PageHeaders = {};
  for (const line of raw.trim().split(/[\r\n]+/)) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}

/** A request body as text, when it is text. */
function bodyText(body: unknown): string | undefined {
  if (body == null) return undefined;
  if (typeof body === 'string') return body.slice(0, PAGE_BODY_CAP_CHARS);
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const parts: string[] = [];
    body.forEach((v, k) => parts.push(`${encodeURIComponent(k)}=${typeof v === 'string' ? encodeURIComponent(v) : '[file]'}`));
    return parts.join('&');
  }
  return undefined;
}

function cap(text: string): { body: string; truncated?: boolean } {
  return text.length > PAGE_BODY_CAP_CHARS
    ? { body: text.slice(0, PAGE_BODY_CAP_CHARS), truncated: true }
    : { body: text };
}

function absolute(url: string, base: string): string {
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

export interface PageHookHandle {
  /** Restore every wrapped built-in (tests). */
  uninstall(): void;
}

/**
 * Wrap the page's built-ins on `w`. `emit` receives every record; `isOn` gates
 * body reading and reporting.
 */
export function installPageHook(w: Window & typeof globalThis, emit: Emit, isOn: () => boolean): PageHookHandle {
  const restore: (() => void)[] = [];
  const stringify = w.JSON.stringify.bind(w.JSON);
  const now = (): number => Date.now();
  const prefix = Math.random().toString(36).slice(2, 8);
  let seq = 0;
  const nextId = (): string => `page.${prefix}.${++seq}`;
  const send = (rec: PageRecord): void => {
    try {
      if (isOn()) emit(rec);
    } catch {
      /* never break the page */
    }
  };
  const replace = <T extends object, K extends keyof T>(obj: T, key: K, value: T[K]): void => {
    const orig = obj[key];
    obj[key] = value;
    restore.push(() => {
      obj[key] = orig;
    });
  };

  // ---------------------------------------------------------------- fetch ---
  const origFetch = w.fetch;
  if (typeof origFetch === 'function') {
    const wrapped = function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const p = origFetch.call(this ?? w, input, init) as Promise<Response>;
      if (!isOn()) return p;
      try {
        const id = nextId();
        const isReq = typeof Request !== 'undefined' && input instanceof Request;
        const url = absolute(isReq ? (input as Request).url : String(input), w.location.href);
        const method = (init?.method ?? (isReq ? (input as Request).method : 'GET')).toUpperCase();
        const headers = { ...(isReq ? headersToRecord((input as Request).headers) : {}), ...headersToRecord(init?.headers) };
        const bodyReady: Promise<string | undefined> =
          init?.body !== undefined
            ? Promise.resolve(bodyText(init.body))
            : isReq && method !== 'GET' && method !== 'HEAD'
              ? (input as Request).clone().text().then((t) => t.slice(0, PAGE_BODY_CAP_CHARS), () => undefined)
              : Promise.resolve(undefined);
        const started = now();
        const requested = bodyReady.then((body) =>
          send({ k: 'req', id, t: started, type: 'Fetch', method, url, headers, ...(body !== undefined ? { body } : {}) }),
        );
        p.then(
          (res) => {
            const mime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
            const base = {
              k: 'res' as const,
              id,
              status: res.status,
              statusText: res.statusText,
              headers: headersToRecord(res.headers),
              mime,
            };
            const readable = res.type !== 'opaque' && isTextMime(mime);
            const body: Promise<{ body: string; truncated?: boolean } | undefined> = readable
              ? Promise.race([
                  res.clone().text().then(cap),
                  new Promise<undefined>((r) => setTimeout(() => r(undefined), BODY_TIMEOUT_MS)),
                ]).catch(() => undefined)
              : Promise.resolve(undefined);
            void Promise.all([requested, body]).then(([, b]) => send({ ...base, t: now(), ...(b ?? {}) }));
          },
          (err: unknown) => {
            void requested.then(() => send({ k: 'fail', id, t: now(), error: String((err as Error)?.message ?? err) }));
          },
        );
      } catch {
        /* reporting failed; the page's request is unaffected */
      }
      return p;
    };
    replace(w, 'fetch', wrapped as typeof w.fetch);
  }

  // ----------------------------------------------------------------- XHR ---
  const XHR = w.XMLHttpRequest?.prototype;
  if (XHR) {
    type Meta = { method: string; url: string; headers: PageHeaders };
    const meta = new WeakMap<XMLHttpRequest, Meta>();
    const origOpen = XHR.open;
    const origSetHeader = XHR.setRequestHeader;
    const origSend = XHR.send;
    replace(XHR, 'open', function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
      try {
        meta.set(this, { method: String(method).toUpperCase(), url: absolute(String(url), w.location.href), headers: {} });
      } catch {
        /* ignore */
      }
      return (origOpen as (...a: unknown[]) => void).call(this, method, url, ...rest);
    } as typeof XHR.open);
    replace(XHR, 'setRequestHeader', function (this: XMLHttpRequest, name: string, value: string) {
      const m = meta.get(this);
      if (m) m.headers[String(name).toLowerCase()] = String(value);
      return origSetHeader.call(this, name, value);
    });
    replace(XHR, 'send', function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
      const m = meta.get(this);
      if (m && isOn()) {
        try {
          const id = nextId();
          const text = bodyText(body);
          send({ k: 'req', id, t: now(), type: 'XHR', method: m.method, url: m.url, headers: { ...m.headers }, ...(text !== undefined ? { body: text } : {}) });
          let aborted = false;
          this.addEventListener('abort', () => (aborted = true));
          this.addEventListener('loadend', () => {
            if (aborted || this.status === 0) {
              send({ k: 'fail', id, t: now(), error: aborted ? 'net::ERR_ABORTED' : 'net::ERR_FAILED' });
              return;
            }
            const headers = parseRawHeaders(this.getAllResponseHeaders());
            const mime = (headers['content-type'] ?? '').split(';')[0]!.trim();
            let out: { body: string; truncated?: boolean } | undefined;
            try {
              if (this.responseType === '' || this.responseType === 'text') out = cap(this.responseText);
              else if (this.responseType === 'json' && this.response != null) out = cap(stringify(this.response));
            } catch {
              out = undefined;
            }
            send({ k: 'res', id, t: now(), status: this.status, statusText: this.statusText, headers, mime, ...(out ?? {}) });
          });
        } catch {
          /* ignore */
        }
      }
      return origSend.call(this, body as XMLHttpRequestBodyInit);
    });
  }

  // ----------------------------------------------------------- WebSocket ---
  const OrigWS = w.WebSocket;
  if (typeof OrigWS === 'function') {
    const Wrapped = new Proxy(OrigWS, {
      construct(target, args: [string | URL, (string | string[])?]) {
        const ws = new target(...args);
        if (!isOn()) return ws;
        try {
          const id = nextId();
          send({ k: 'ws-open', id, t: now(), url: absolute(String(args[0]), w.location.href) });
          const frame = (dir: 'sent' | 'recv', data: unknown): void => {
            const text = typeof data === 'string';
            send({ k: 'ws-frame', id, t: now(), dir, opcode: text ? 1 : 2, data: text ? (data as string) : '' });
          };
          const origWsSend = ws.send;
          ws.send = function (data: string | ArrayBufferLike | Blob | ArrayBufferView) {
            frame('sent', data);
            return origWsSend.call(this, data);
          };
          ws.addEventListener('message', (e) => frame('recv', e.data));
          ws.addEventListener('close', () => send({ k: 'ws-close', id, t: now() }));
        } catch {
          /* ignore */
        }
        return ws;
      },
    });
    replace(w, 'WebSocket', Wrapped);
  }

  // ------------------------------------------------------------- console ---
  const levels = {
    log: 'log',
    info: 'info',
    warn: 'warning',
    error: 'error',
    debug: 'debug',
    trace: 'trace',
  } as const;
  for (const [name, level] of Object.entries(levels) as [keyof typeof levels, (typeof levels)[keyof typeof levels]][]) {
    const orig = w.console[name];
    if (typeof orig !== 'function') continue;
    replace(w.console, name, function (this: Console, ...args: unknown[]) {
      if (isOn()) {
        try {
          send({ k: 'console', t: now(), level, args: args.map((a) => toRemoteObject(a, stringify)), stack: parseStack(new Error().stack) });
        } catch {
          /* ignore */
        }
      }
      return (orig as (...a: unknown[]) => void).apply(this, args);
    } as Console[typeof name]);
  }
  const origAssert = w.console.assert;
  if (typeof origAssert === 'function') {
    replace(w.console, 'assert', function (this: Console, cond?: boolean, ...args: unknown[]) {
      if (!cond && isOn()) {
        try {
          const shown = args.length ? args : ['Assertion failed'];
          send({ k: 'console', t: now(), level: 'assert', args: shown.map((a) => toRemoteObject(a, stringify)), stack: parseStack(new Error().stack) });
        } catch {
          /* ignore */
        }
      }
      return (origAssert as (...a: unknown[]) => void).call(this, cond, ...args);
    });
  }

  // -------------------------------------------------------------- errors ---
  const onError = (e: ErrorEvent): void => {
    if (!isOn()) return;
    const err = e.error as Error | undefined;
    const description = err instanceof Error ? err.stack && err.stack.includes(err.message) ? err.stack : `${err.name}: ${err.message}\n${err.stack ?? ''}` : undefined;
    const stack = err instanceof Error ? parseStack(err.stack, false) : [];
    if (!stack.length && e.filename) {
      stack.push({ functionName: '', url: e.filename, lineNumber: Math.max(0, e.lineno - 1), columnNumber: Math.max(0, e.colno - 1) });
    }
    send({ k: 'exception', t: now(), origin: 'error', message: e.message || String(err ?? 'Script error.'), ...(description ? { description } : {}), stack });
  };
  const onRejection = (e: PromiseRejectionEvent): void => {
    if (!isOn()) return;
    const r = e.reason as unknown;
    const isErr = r instanceof Error;
    const message = isErr ? `Uncaught (in promise) ${r.name}: ${r.message}` : `Uncaught (in promise) ${toRemoteObject(r, stringify).description ?? String((toRemoteObject(r, stringify) as { value?: unknown }).value)}`;
    send({
      k: 'exception',
      t: now(),
      origin: 'rejection',
      message,
      ...(isErr ? { description: `${message}\n${r.stack ?? ''}` } : {}),
      stack: isErr ? parseStack(r.stack, false) : [],
    });
  };
  w.addEventListener('error', onError);
  w.addEventListener('unhandledrejection', onRejection);
  restore.push(() => {
    w.removeEventListener('error', onError);
    w.removeEventListener('unhandledrejection', onRejection);
  });

  // ------------------------------------------------------ history / open ---
  for (const method of ['pushState', 'replaceState'] as const) {
    const orig = w.history[method];
    replace(w.history, method, function (this: History, ...args: Parameters<History['pushState']>) {
      const r = orig.apply(this, args);
      send({ k: 'route', t: now(), url: w.location.href, method });
      return r;
    });
  }
  const onHash = (): void => send({ k: 'route', t: now(), url: w.location.href, method: 'hash' });
  const onPop = (): void => send({ k: 'route', t: now(), url: w.location.href, method: 'popstate' });
  w.addEventListener('hashchange', onHash);
  w.addEventListener('popstate', onPop);
  restore.push(() => {
    w.removeEventListener('hashchange', onHash);
    w.removeEventListener('popstate', onPop);
  });
  const origOpen = w.open;
  if (typeof origOpen === 'function') {
    replace(w, 'open', function (this: Window, url?: string | URL, ...rest: unknown[]) {
      const r = (origOpen as (...a: unknown[]) => Window | null).call(this, url, ...rest);
      if (url !== undefined && String(url)) send({ k: 'open', t: now(), url: absolute(String(url), w.location.href) });
      return r;
    } as typeof w.open);
  }

  // Links that open a new tab or window (Safari reports no opener for them).
  const onClick = (e: MouseEvent): void => {
    try {
      const target = e.target as Element | null;
      const a = target?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a) return;
      const t = (a.getAttribute('target') ?? '').toLowerCase();
      const newTab = (t && t !== '_self' && t !== '_parent' && t !== '_top') || e.metaKey || e.ctrlKey || e.button === 1;
      if (newTab) send({ k: 'open', t: now(), url: a.href });
    } catch {
      /* ignore */
    }
  };
  w.document.addEventListener('click', onClick, true);
  w.document.addEventListener('auxclick', onClick, true);
  restore.push(() => {
    w.document.removeEventListener('click', onClick, true);
    w.document.removeEventListener('auxclick', onClick, true);
  });

  return {
    uninstall() {
      while (restore.length) restore.pop()!();
    },
  };
}
