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
  PAGE_WS_FRAME_CHARS,
  PAGE_WS_FRAMES,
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
  let text: string | undefined;
  try {
    // A plain copy first: JSON.stringify on the page's object would run its
    // getters and toJSON, which can change the app being recorded.
    const budget: CopyBudget = { left: COPY_NODES, over: false };
    const copy = plainCopy(v, 0, new WeakSet(), budget);
    // Too big to keep whole (the text would pass ARG_CAP): summarize below
    // without stringifying it.
    text = budget.over ? undefined : stringify(copy);
  } catch {
    return { type: 'object', subtype: Array.isArray(v) ? 'array' : undefined, description: Object.prototype.toString.call(v) };
  }
  // `json` asks the recorder to redact fields (password, token…) before the
  // text is kept; a cut-off document couldn't be, so long ones are summarized.
  if (text === undefined || text.length > ARG_CAP) {
    return { type: 'object', subtype: Array.isArray(v) ? 'array' : undefined, description: Array.isArray(v) ? `Array(${(v as unknown[]).length})` : 'Object' };
  }
  return { type: 'object', subtype: Array.isArray(v) ? 'array' : undefined, description: text, json: true };
}

const COPY_DEPTH = 4;
const COPY_KEYS = 50;
/**
 * Values copied per logged argument. Each takes a few characters of JSON at
 * least, so a copy that needs more could never fit in ARG_CAP; stopping here
 * keeps a large logged object (a whole app state) from stalling the page.
 */
const COPY_NODES = 1500;

interface CopyBudget {
  left: number;
  over: boolean;
}

/**
 * A JSON-safe copy of a logged value made from own data properties only:
 * getters show as "[Getter]" and are never called, functions (including a
 * toJSON) as "[Function]", cycles as "[Circular]". No page code runs, except
 * the traps of a Proxy, which can't be told apart.
 */
export function plainCopy(
  v: unknown,
  depth: number,
  seen: WeakSet<object>,
  budget: CopyBudget = { left: Infinity, over: false },
): unknown {
  if (budget.left-- <= 0) {
    budget.over = true;
    return '[…]';
  }
  const t = typeof v;
  if (v === null || t === 'string' || t === 'number' || t === 'boolean') return v;
  if (t === 'undefined') return undefined;
  if (t === 'function') return '[Function]';
  if (t === 'bigint' || t === 'symbol') return String(v);
  const o = v as object;
  if (seen.has(o)) return '[Circular]';
  if (depth >= COPY_DEPTH) return Array.isArray(o) ? '[Array]' : '[Object]';
  seen.add(o);
  if (o instanceof Error) return { name: o.name, message: o.message };
  if (o instanceof Date) return Date.prototype.toISOString.call(o);
  if (typeof Element !== 'undefined' && o instanceof Element) return `<${o.tagName.toLowerCase()}>`;
  // Binary data and collections: a summary, never their contents (a big
  // typed array would otherwise mean millions of keys).
  if (ArrayBuffer.isView(o)) {
    const n = o instanceof DataView ? o.byteLength : (o as unknown as { length: number }).length;
    return `${Object.prototype.toString.call(o).slice(8, -1)}(${n})`;
  }
  if (o instanceof ArrayBuffer) return `ArrayBuffer(${o.byteLength})`;
  if (o instanceof Map) return `Map(${o.size})`;
  if (o instanceof Set) return `Set(${o.size})`;
  if (o instanceof WeakMap || o instanceof WeakSet || o instanceof Promise) return `[${Object.prototype.toString.call(o).slice(8, -1)}]`;
  const field = (key: PropertyKey): unknown => {
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (!d) return undefined;
    return 'value' in d ? plainCopy(d.value, depth + 1, seen, budget) : '[Getter]';
  };
  if (Array.isArray(o)) {
    const out: unknown[] = [];
    for (let i = 0; i < Math.min(o.length, COPY_KEYS) && !budget.over; i++) out.push(field(i) ?? null);
    if (o.length > COPY_KEYS) out.push(`… ${o.length - COPY_KEYS} more`);
    return out;
  }
  // Stop after COPY_KEYS own keys instead of listing them all.
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const k in o) {
    if (!Object.prototype.hasOwnProperty.call(o, k)) continue;
    if (budget.over) break;
    if (n++ >= COPY_KEYS) {
      out['…'] = 'more';
      break;
    }
    out[k] = field(k);
  }
  return out;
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
  // A cut body can't be redacted reliably (a JSON document cut mid-value no
  // longer parses), so bodies over the cap are left out, never truncated.
  if (typeof body === 'string') return body.length > PAGE_BODY_CAP_CHARS ? undefined : body;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    const s = body.toString();
    return s.length > PAGE_BODY_CAP_CHARS ? undefined : s;
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const parts: string[] = [];
    let length = 0;
    let over = false;
    body.forEach((v, k) => {
      if (over) return;
      const part = `${encodeURIComponent(k)}=${typeof v === 'string' ? encodeURIComponent(v) : '[file]'}`;
      length += part.length + 1;
      if (length > PAGE_BODY_CAP_CHARS) over = true;
      else parts.push(part);
    });
    return over ? undefined : parts.join('&');
  }
  return undefined;
}

/** The whole text, or nothing when it is over the cap (see bodyText). */
function whole(text: string): string | undefined {
  return text.length > PAGE_BODY_CAP_CHARS ? undefined : text;
}

function absolute(url: string, base: string): string {
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

/**
 * A body stream as text, or nothing if it is longer than the cap, isn't done
 * within `BODY_TIMEOUT_MS`, or fails. Reading stops (and cancels the stream)
 * as soon as either limit is hit, so long or endless streams never pile up.
 */
async function readWhole(stream: ReadableStream<Uint8Array> | null | undefined): Promise<string | undefined> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    if (!stream) return undefined;
    reader = stream.getReader();
  } catch {
    return undefined;
  }
  const decoder = new TextDecoder();
  let text = '';
  let gaveUp = false;
  const deadline = setTimeout(() => {
    gaveUp = true;
    void reader.cancel().catch(() => {});
  }, BODY_TIMEOUT_MS);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > PAGE_BODY_CAP_CHARS) {
        gaveUp = true;
        void reader.cancel().catch(() => {});
        break;
      }
    }
  } catch {
    return undefined;
  } finally {
    clearTimeout(deadline);
  }
  return gaveUp ? undefined : text + decoder.decode();
}

function cloneBody(r: Request | Response): ReadableStream<Uint8Array> | null | undefined {
  try {
    return r.clone().body;
  } catch {
    return undefined;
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
  // Relative URLs resolve against the document's base URL (<base href>), as the browser does.
  const base = (): string => w.document?.baseURI || w.location.href;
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
      if (!isOn()) return origFetch.call(this ?? w, input, init) as Promise<Response>;
      // Read what we need from a Request before fetch consumes its body.
      let id = '';
      let started = 0;
      let meta: { url: string; method: string; headers: PageHeaders; body: Promise<string | undefined> } | undefined;
      try {
        id = nextId();
        started = now();
        const isReq = typeof Request !== 'undefined' && input instanceof Request;
        const req = input as Request;
        const method = (init?.method ?? (isReq ? req.method : 'GET')).toUpperCase();
        // Headers given in init replace the Request's, as fetch does.
        const headers = init?.headers !== undefined ? headersToRecord(init.headers) : isReq ? headersToRecord(req.headers) : {};
        let body: Promise<string | undefined> = Promise.resolve(undefined);
        if (init?.body !== undefined) body = Promise.resolve(bodyText(init.body));
        else if (isReq && method !== 'GET' && method !== 'HEAD' && isTextMime(headers['content-type'] ?? '')) {
          // Text uploads only, read before fetch consumes the body and stopped at the cap.
          body = readWhole(cloneBody(req));
        }
        meta = {
          url: absolute(isReq ? req.url : String(input), base()),
          method,
          headers,
          body,
        };
      } catch {
        meta = undefined;
      }
      const p = origFetch.call(this ?? w, input, init) as Promise<Response>;
      if (!meta) return p;
      try {
        const m = meta;
        const requested = m.body.then((body) =>
          send({ k: 'req', id, t: started, type: 'Fetch', method: m.method, url: m.url, headers: m.headers, ...(body !== undefined ? { body } : {}) }),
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
            const body = res.type !== 'opaque' && isTextMime(mime) ? readWhole(cloneBody(res)) : Promise.resolve(undefined);
            void Promise.all([requested, body]).then(([, b]) => send({ ...base, t: now(), ...(b !== undefined ? { body: b } : {}) }));
          },
          (err: unknown) => {
            void requested.then(() => send({ k: 'fail', id, t: now(), error: String((err as Error)?.message ?? err) }));
          },
        );
      } catch {
        /* reporting failed; the page's request is unaffected */
      }
      // Our handlers above mark `p` as handled. Hand the page a promise of its
      // own so a fetch failure it ignores is still an unhandled rejection.
      return p.then((r) => r);
    };
    replace(w, 'fetch', wrapped as typeof w.fetch);
  }

  // ----------------------------------------------------------------- XHR ---
  const XHR = w.XMLHttpRequest?.prototype;
  if (XHR) {
    // `id` is the request in flight; listeners are added once per object and
    // report only for it, so a reused XHR never reports an earlier request again.
    type Meta = { method: string; url: string; headers: PageHeaders; id?: string; aborted?: boolean; listening?: boolean };
    const meta = new WeakMap<XMLHttpRequest, Meta>();
    const origOpen = XHR.open;
    const origSetHeader = XHR.setRequestHeader;
    const origSend = XHR.send;
    const finish = (xhr: XMLHttpRequest, m: Meta): void => {
      const id = m.id;
      if (!id || xhr.readyState !== 4) return;
      m.id = undefined;
      if (m.aborted || xhr.status === 0) {
        send({ k: 'fail', id, t: now(), error: m.aborted ? 'net::ERR_ABORTED' : 'net::ERR_FAILED' });
        return;
      }
      const headers = parseRawHeaders(xhr.getAllResponseHeaders());
      const mime = (headers['content-type'] ?? '').split(';')[0]!.trim();
      let out: string | undefined;
      try {
        if (xhr.responseType === '' || xhr.responseType === 'text') out = whole(xhr.responseText);
        else if (xhr.responseType === 'json' && xhr.response != null) out = whole(stringify(xhr.response));
      } catch {
        out = undefined;
      }
      send({ k: 'res', id, t: now(), status: xhr.status, statusText: xhr.statusText, headers, mime, ...(out !== undefined ? { body: out } : {}) });
    };
    replace(XHR, 'open', function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
      try {
        const prev = meta.get(this);
        if (prev?.id) {
          // Reused from its own load handler, the request is complete (DONE)
          // but loadend hasn't fired yet: report its response now. Otherwise
          // open() aborts a request in flight, without an abort event.
          if (this.readyState === 4) finish(this, prev);
          else send({ k: 'fail', id: prev.id, t: now(), error: 'net::ERR_ABORTED' });
        }
        meta.set(this, { method: String(method).toUpperCase(), url: absolute(String(url), base()), headers: {}, listening: prev?.listening });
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
          m.id = id;
          m.aborted = false;
          if (!m.listening) {
            m.listening = true;
            const xhr = this;
            xhr.addEventListener('abort', () => {
              const cur = meta.get(xhr);
              if (cur) cur.aborted = true;
            });
            // A loadend arriving after the page reopened the XHR (readyState is
            // no longer DONE) belongs to the earlier request, already reported.
            xhr.addEventListener('loadend', () => {
              const cur = meta.get(xhr);
              if (cur) finish(xhr, cur);
            });
          }
          const text = bodyText(body);
          send({ k: 'req', id, t: now(), type: 'XHR', method: m.method, url: m.url, headers: { ...m.headers }, ...(text !== undefined ? { body: text } : {}) });
        } catch {
          /* ignore */
        }
      }
      try {
        return origSend.call(this, body as XMLHttpRequestBodyInit);
      } catch (e) {
        // send() refused (wrong state): close out the request reported above.
        if (m?.id) {
          send({ k: 'fail', id: m.id, t: now(), error: String((e as Error)?.message ?? e) });
          m.id = undefined;
        }
        throw e;
      }
    });
  }

  // ----------------------------------------------------------- WebSocket ---
  const OrigWS = w.WebSocket;
  if (typeof OrigWS === 'function') {
    const Wrapped = new Proxy(OrigWS, {
      construct(target, args: [string | URL, (string | string[])?], newTarget) {
        // Reflect.construct keeps subclasses (class X extends WebSocket) intact.
        const ws = Reflect.construct(target, args, newTarget) as WebSocket;
        if (!isOn()) return ws;
        try {
          const id = nextId();
          send({ k: 'ws-open', id, t: now(), url: absolute(String(args[0]), base()) });
          // The recorder keeps the first PAGE_WS_FRAMES frames of a socket and
          // the start of each; don't copy more than that out of the page.
          let frames = 0;
          const frame = (dir: 'sent' | 'recv', data: unknown): void => {
            if (frames++ >= PAGE_WS_FRAMES) return;
            const text = typeof data === 'string';
            send({ k: 'ws-frame', id, t: now(), dir, opcode: text ? 1 : 2, data: text ? (data as string).slice(0, PAGE_WS_FRAME_CHARS) : '' });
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
    if (r instanceof Error) {
      const message = `Uncaught (in promise) ${r.name}: ${r.message}`;
      send({ k: 'exception', t: now(), origin: 'rejection', message, description: `${message}\n${r.stack ?? ''}`, stack: parseStack(r.stack, false) });
      return;
    }
    // Any other reason goes as a value, so its fields get the same redaction
    // as logged objects before it becomes text.
    send({ k: 'exception', t: now(), origin: 'rejection', message: 'Uncaught (in promise)', reason: toRemoteObject(r, stringify), stack: [] });
  };
  w.addEventListener('error', onError);
  w.addEventListener('unhandledrejection', onRejection);
  restore.push(() => {
    w.removeEventListener('error', onError);
    w.removeEventListener('unhandledrejection', onRejection);
  });

  // ------------------------------------------------------ history / open ---
  // One record per change of address: Back between hash routes fires both
  // popstate and hashchange, and replaceState often keeps the same URL.
  let lastRoute = w.location.href;
  const route = (method: 'pushState' | 'replaceState' | 'hash' | 'popstate'): void => {
    const url = w.location.href;
    if (url === lastRoute) return;
    lastRoute = url;
    send({ k: 'route', t: now(), url, method });
  };
  for (const method of ['pushState', 'replaceState'] as const) {
    const orig = w.history[method];
    replace(w.history, method, function (this: History, ...args: Parameters<History['pushState']>) {
      const r = orig.apply(this, args);
      route(method);
      return r;
    });
  }
  const onHash = (): void => route('hash');
  const onPop = (): void => route('popstate');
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
      if (url !== undefined && String(url)) send({ k: 'open', t: now(), url: absolute(String(url), base()) });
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
