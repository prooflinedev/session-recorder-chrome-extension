/**
 * Records the main-world page hook (`entrypoints/page-hook.ts`) reports, and the
 * DOM event names it uses to talk to the isolated-world relay.
 *
 * Used where the browser has no `chrome.debugger` (Safari): the hook wraps the
 * page's fetch, XMLHttpRequest, WebSocket, console and error reporting, and
 * `PageCaptureSource` turns these records into the CDP-shaped events the network
 * and console capturers already parse. Everything here is reported by the page
 * itself, so a page can hide or invent its own traffic.
 */

/** Hook -> relay: a JSON-encoded `PageRecord[]` in `detail`. */
export const PAGE_RECORDS_EVENT = '__sr_page_records';
/** Hook -> relay: the hook started and is waiting for the relay. */
export const PAGE_HELLO_EVENT = '__sr_page_hello';
/** Relay -> hook: JSON `{ ready?: boolean; on?: boolean }` in `detail`. */
export const PAGE_CONTROL_EVENT = '__sr_page_control';

/** Largest body (characters) the hook keeps; longer bodies are left out whole. */
export const PAGE_BODY_CAP_CHARS = 5 * 1024 * 1024;
/**
 * WebSocket text sent per frame: more than the recorder keeps
 * (WS_FRAME_TEXT_CAP in network.ts), so it still marks long frames truncated.
 */
export const PAGE_WS_FRAME_CHARS = 8 * 1024;
/** Frames reported per socket, the number the recorder keeps (WS_FRAME_CAP). */
export const PAGE_WS_FRAMES = 100;
/** Records kept while the relay isn't listening yet. */
export const PAGE_QUEUE_CAP = 1000;

/** CDP RemoteObject subset, as the console capturer reads it. */
export interface PageRemoteObject {
  type: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  /** `description` is the object as JSON; field redaction applies before it is kept. */
  json?: boolean;
}

/** CDP call frame subset. */
export interface PageCallFrame {
  functionName: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
}

export type PageHeaders = Record<string, string>;

export type PageRecord =
  | {
      k: 'req';
      id: string;
      t: number;
      type: 'Fetch' | 'XHR';
      method: string;
      url: string;
      headers: PageHeaders;
      body?: string;
    }
  | {
      k: 'res';
      id: string;
      t: number;
      status: number;
      statusText: string;
      headers: PageHeaders;
      mime: string;
      /** Absent when the body is binary, opaque, unreadable or over the cap. */
      body?: string;
    }
  | { k: 'fail'; id: string; t: number; error: string }
  | { k: 'ws-open'; id: string; t: number; url: string }
  | { k: 'ws-frame'; id: string; t: number; dir: 'sent' | 'recv'; opcode: 1 | 2; data: string }
  | { k: 'ws-close'; id: string; t: number }
  | {
      k: 'console';
      t: number;
      level: 'log' | 'info' | 'warning' | 'error' | 'debug' | 'trace' | 'assert';
      args: PageRemoteObject[];
      stack?: PageCallFrame[];
    }
  | {
      k: 'exception';
      t: number;
      origin: 'error' | 'rejection';
      message: string;
      /** Error.stack: first line is the message. */
      description?: string;
      /** A rejection reason that isn't an Error; appended to the message after redaction. */
      reason?: PageRemoteObject;
      stack?: PageCallFrame[];
    }
  | { k: 'route'; t: number; url: string; method: 'pushState' | 'replaceState' | 'hash' | 'popstate' }
  | { k: 'open'; t: number; url: string };
