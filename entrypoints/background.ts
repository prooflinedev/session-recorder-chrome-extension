import {
  prepareTranscriptionRetry,
  transcriptionFailure,
  transcriptionRequestId,
} from '@/lib/transcription/retry';
import { loadProoflineSettings, requireConnection } from '@/lib/proofline/settings';
import { prooflineRecentlyUnavailable, prooflineUnavailableError } from '@/lib/proofline/client';
import { extractPageKeyterms } from '@/lib/transcription/vocabulary';
/**
 * Background service worker — the session orchestrator.
 *
 * This is the central integration point of the extension: it owns the session
 * state machine, wires every capture source (debugger / network / console /
 * screenshots / multi-tab) into a single `recordEvent` funnel, persists through
 * the storage layer, drives audio + transcription, and answers every typed
 * request from the side panel, options page, content scripts, and offscreen doc.
 *
 * Every captured event — from any source — flows through `recordEvent`, the one
 * place that stamps `t`, importance, and `protected`, updates counts, feeds the
 * live ticker, and lets the screenshot scheduler react. Nothing bypasses it.
 */

import { defineBackground } from 'wxt/utils/define-background';

import {
  broadcast,
  onMessage,
  OFFSCREEN_MARKER,
  sendToTab,
  type AppState,
  type RequestMessage,
} from '@/lib/messaging';
import type {
  AnnotationPayload,
  AnnotationShape,
  Asset,
  AssetKind,
  CaptureSettings,
  EventType,
  FilePayload,
  RawEvent,
  ScreenshotPayload,
  Session,
  SessionEvent,
  TabInfo,
  VoiceSegmentPayload,
} from '@/lib/session/types';
import { PROTECTED_TYPES, isDictatedSpeech, scoreEvent } from '@/lib/session/events';
import {
  makeDefaultSettings,
  STORAGE_KEYS,
} from '@/lib/session/settings';
import {
  appendEvents,
  createSession,
  deleteSession,
  EventWriter,
  getAsset,
  getAssetsMeta,
  getEvents,
  getSession,
  listSessions,
  migrateLegacyStorage,
  putAsset,
  storageEstimate,
  updateSession,
} from '@/lib/storage';
import { createCaptureSource, type CaptureSource } from '@/lib/capture/source';
import { PageCaptureSource } from '@/lib/capture/page-source';
import { redactBody, redactUrl } from '@/lib/capture/redaction';
import { SAFARI_CHECK, isCheckPage, summarizeEvent } from '@/lib/dev/safari-check';
import type { PageRecord } from '@/lib/capture/page-protocol';
import { NetworkCapturer } from '@/lib/capture/network';
import { ConsoleCapturer } from '@/lib/capture/console';
import { ScreenshotScheduler } from '@/lib/capture/screenshots';
import { MultiTabTracker } from '@/lib/capture/multitab';
import { newId } from '@/lib/util/ids';
import { setDecodeHost, transcribe } from '@/lib/transcription';
import { createDeferredList } from '@/lib/transcription/deferred';
import type { TranscriptionConfig } from '@/lib/transcription/provider';
import { estimateForLevels } from '@/lib/export/bundle';
import { nameRecordedSession } from '@/lib/sharing/session-title';
import {
  addListenerIfPresent,
  capabilities,
  openRecorderUI,
  recorderWindowClosed,
  recorderWindowOpen,
  removeListenerIfPresent,
  restrictStorageToTrustedContexts,
} from '@/lib/platform';

// ----------------------------------------------------------------------------
// Constants
// ----------------------------------------------------------------------------

const HEARTBEAT_ALARM = 'sr-heartbeat';
/** Retries transcription that waited on an unreachable Proofline. */
const PROOFLINE_RETRY_ALARM = 'sr-proofline-retry';
/** storage.local: sessions with transcription waiting for Proofline. */
const PROOFLINE_DEFERRED_KEY = 'prooflineDeferredSessions';

/** Safari: no recorder window or report page is open to decode narration audio. */
class DecodeHostMissingError extends Error {
  constructor() {
    super('Open the Session Recorder window or the report page to transcribe this narration.');
    this.name = 'DecodeHostMissingError';
  }
}

const OFFSCREEN_PATH = 'offscreen.html';
const MIC_PERMISSION_PATH = 'mic-permission.html';
/** Main-world page hook (browsers without chrome.debugger; lib/capture/page-source). */
const PAGE_HOOK_FILE = 'page-hook.js';
const PAGE_HOOK_SCRIPT_ID = 'sr-page-hook';
/** Shown in every report recorded through the page hook, so readers know its limits. */
const PAGE_CAPTURE_NOTE =
  'Network and console were captured from inside the page (this browser has no debugger access): ' +
  'fetch, XHR and WebSocket traffic only, response headers limited to what the server exposes to the page, ' +
  'no redirect hops, and no capture in workers or in frames without their own address.';

/**
 * Event types still accepted while paused: the user's explicit signals, plus
 * every asset-backed event. The latter is important because these events are
 * only emitted AFTER their blob has already been persisted (a manual screenshot,
 * an annotation-exit shot, a file the user attached, or the final voice segment
 * flushed as the recorder pauses). Dropping them here would orphan the stored
 * asset and inflate `assetBytes` with bytes nothing references.
 */
const ALLOWED_WHILE_PAUSED: ReadonlySet<EventType> = new Set<EventType>([
  'marker',
  'note',
  'session-note',
  'voice-segment',
  // Pausing the session pauses video capture, and the paused recorder flushes
  // its segment AFTER `paused` is already set — dropping it here would orphan
  // the just-stored video asset (same rationale as voice-segment above).
  'video-segment',
  'screenshot',
  'annotation',
  'annotation-start',
  'file-captured',
  'file-attached',
]);

/** Console methods routed to the console capturer (everything else is Network.*). */
const CONSOLE_METHODS = new Set<string>([
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Log.entryAdded',
]);

// ----------------------------------------------------------------------------
// Small pure helpers (module scope)
// ----------------------------------------------------------------------------

function errMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  const m = (e as { message?: unknown })?.message;
  return typeof m === 'string' ? m : String(e);
}

/** Decode a base64 (no data: prefix) string to bytes, in a service worker. */
function base64ToBytes(base64: string): Uint8Array {
  const bin = atob(base64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** Convert a `data:` URL to a Blob. `fetch` handles data URLs in workers. */
async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  const res = await fetch(dataUrl);
  return res.blob();
}

/** Name a session after the page it started on: the tab title, else its host. */
function sessionNameFor(tab: chrome.tabs.Tab, now: number): string {
  const title = (tab.title ?? '').replace(/\s+/g, ' ').trim();
  if (title) return title.length > 70 ? `${title.slice(0, 69)}…` : title;
  try {
    const host = new URL(tab.url ?? '').hostname.replace(/^www\./, '');
    if (host) return host;
  } catch {
    /* fall through */
  }
  return `Session ${new Date(now).toLocaleDateString()}`;
}

// ----------------------------------------------------------------------------
// Orchestrator
// ----------------------------------------------------------------------------

/** The page-comment composer that receives dictated speech. */
interface DictationTarget {
  tabId: number;
  id: string;
  /** Session-relative time (ms) from which speech belongs to this composer. */
  since: number;
  sessionId: string;
}

class Orchestrator {
  private readonly prooflineDeferred = createDeferredList(chrome.storage.local, PROOFLINE_DEFERRED_KEY);
  // --- session state ---
  private current: Session | null = null;
  private sessionStartEpoch = 0;
  private paused = false;
  private micOn = false;
  private videoOn = false;
  private annotating = false;
  private pointing = false;

  private writer: EventWriter | null = null;
  /** Last ~30 materialized events for the live ticker. */
  private recent: SessionEvent[] = [];

  /** Most recently activated session tab, for resolving "the active tab". */
  private lastActiveSessionTab: number | undefined;
  /** assetId of the last stored annotation-triggered screenshot. */
  private lastAnnotationShot: string | undefined;
  /** Set only on the last error, surfaced in broadcast state. */
  private lastError: string | undefined;
  /** The most recently stopped session, kept in state until dismissed/replaced. */
  private lastStopped: Session | null = null;
  /** Synchronous guard so concurrent rehydrate() calls don't double-run. */
  private rehydrating = false;
  /** True while the mic is streaming live transcripts (vs batch segments). */
  private micStreaming = false;
  private dictationTarget?: DictationTarget;
  /** The composer that most recently stopped accepting speech, with its end time. */
  private closedDictation?: DictationTarget & { until: number };
  /** Batch transcription jobs (voice-segment event id) waiting for a composer's speech. */
  private dictationJobs = new Map<string, string>();
  private pageKeyterms: string[] = [];
  private vocabularyReady: Promise<void> = Promise.resolve();
  private vocabularyCache = new Map<string, Promise<string[]>>();

  /** Resume came while the markup editor was open (see annotation exit). */
  private resumedDuringMarkup = false;

  /** Until then, managed transcription finds no Safari decode host without waiting. */
  private noDecodeHostUntil = 0;

  /** Session started by the real-Safari check (check builds only). */
  private checkSessionId: string | undefined;

  // --- navigation listeners (bound refs so we can unregister) ---
  private navRegistered = false;

  // --- transcription queue ---
  private readonly transcribing = new Set<string>();
  private readonly transQueue: { sessionId: string; event: SessionEvent }[] = [];
  private transRunning = false;
  private transDone = 0;
  private transTotal = 0;

  // --- capture modules ---
  /** Deep capture: chrome.debugger in Chrome (see lib/capture/source.ts). */
  private readonly dbg: CaptureSource;
  private readonly network: NetworkCapturer;
  private readonly console: ConsoleCapturer;
  private readonly screenshots: ScreenshotScheduler;
  private readonly multitab: MultiTabTracker;

  constructor() {
    this.dbg = createCaptureSource({
      injectHook: (tabId) => this.injectPageHook(tabId),
      setRegistered: (on) => this.setPageHookRegistered(on),
      captureVisibleTab: (tabId, quality) => this.captureVisible(tabId, quality),
      onPageNavigation: (tabId, rec) => this.onPageNavigation(tabId, rec),
      redactJson: (json) => {
        const s = this.activeSettings();
        return s.redactionEnabled ? redactBody(json, 'application/json', s.customRedaction).text : json;
      },
    });

    this.network = new NetworkCapturer({
      send: (tabId, method, params) => this.dbg.send(tabId, method, params),
      getSettings: () => this.activeSettings(),
      emit: (raw) => this.recordEvent(raw),
      storeBodyAsset: this.storeBodyAsset,
      sessionStart: () => this.sessionStartEpoch,
    });

    this.console = new ConsoleCapturer(
      (raw) => this.recordEvent(raw),
      () => this.activeSettings(),
    );

    this.screenshots = new ScreenshotScheduler({
      captureScreenshot: (tabId, quality) =>
        this.dbg.captureScreenshot(tabId, quality),
      getSettings: () => this.activeSettings(),
      emit: (raw) => this.recordEvent(raw),
      storeScreenshot: this.storeScreenshot,
      sessionId: () => this.current?.id,
    });

    this.multitab = new MultiTabTracker({
      isSessionTab: (tabId) => this.isSessionTab(tabId),
      adopt: (tabId, openerTabId, urlHint) => this.adopt(tabId, openerTabId, urlHint),
      onActivated: (tabId) => this.onTabActivated(tabId),
      onClosed: (tabId) => this.onTabClosed(tabId),
    });
  }

  // --------------------------------------------------------------------------
  // Boot — register the always-on chrome listeners exactly once.
  // --------------------------------------------------------------------------

  init(): void {
    // CDP fan-out: one shared listener in the capture source, routed here.
    this.dbg.onEvent((tabId, method, params) => {
      if (method.startsWith('Network.')) {
        this.network.handle(tabId, method, params);
      } else if (CONSOLE_METHODS.has(method)) {
        this.console.handle(tabId, method, params);
      }
    });
    this.dbg.onDetach((tabId, reason) => this.onDebuggerDetach(tabId, reason));

    // Typed request/response messaging.
    onMessage((msg, sender) => this.handleMessage(msg, sender));

    // Keyboard commands.
    chrome.commands.onCommand.addListener((command) => {
      void this.onCommand(command);
    });

    // Heartbeat: flush the event buffer + persist counts while recording.
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === PROOFLINE_RETRY_ALARM) {
        void this.retryDeferredTranscription();
        return;
      }
      if (alarm.name !== HEARTBEAT_ALARM) return;
      void this.writer?.flush().catch(() => {});
      void this.persistSession();
    });

    // Safari: the recorder window hosts the microphone (AudioHost). Closing it
    // ends the recording there, so don't keep claiming the mic is on.
    if (!capabilities.offscreen()) {
      addListenerIfPresent(chrome.windows?.onRemoved, (windowId: number) => {
        void this.onRecorderWindowMaybeClosed(windowId);
      });
    }

    // Toolbar click opens the recorder UI (side panel, or a window) for that tab.
    chrome.action.onClicked.addListener((tab) => {
      void openRecorderUI(tab).catch(() => {});
    });

    // Service-worker lifecycle: recover a live session.
    chrome.runtime.onStartup.addListener(() => void this.rehydrate());
    chrome.runtime.onInstalled.addListener(() => void this.rehydrate());

    // Also attempt recovery on plain SW wake (no onStartup fires then).
    void this.rehydrate();
  }

  // --------------------------------------------------------------------------
  // The one event funnel. Every capture source ends up here.
  // --------------------------------------------------------------------------

  private recordEvent(raw: RawEvent): SessionEvent | undefined {
    const session = this.current;
    if (!session) return undefined;

    const type = raw.type;
    // While paused, drop capture events but keep the user's explicit signals.
    if (this.paused && !ALLOWED_WHILE_PAUSED.has(type)) return undefined;

    const at = raw.at ?? Date.now();
    const event = {
      id: newId('evt'),
      sessionId: session.id,
      t: at - this.sessionStartEpoch,
      tabId: raw.tabId,
      type,
      payload: raw.payload,
      importance: scoreEvent(raw),
      protected: PROTECTED_TYPES.has(type),
    } as SessionEvent;

    // Persist (batched) + keep the summary counts current.
    this.writer?.add(event);
    session.counts[type] = (session.counts[type] ?? 0) + 1;

    // Remember an annotation screenshot's asset so annotation/exit can link it.
    if (type === 'screenshot') {
      const p = event.payload as ScreenshotPayload;
      if (p.trigger === 'annotation') this.lastAnnotationShot = p.assetId;
    }

    // Live ticker.
    this.pushRecent(event);
    broadcast({ kind: 'event/tick', event, counts: session.counts });

    // Let the screenshot policy react to the just-recorded event.
    this.screenshots.onEvent(event);

    return event;
  }

  private pushRecent(event: SessionEvent): void {
    this.recent.push(event);
    if (this.recent.length > 30) this.recent = this.recent.slice(-30);
  }

  private updateRecent(event: SessionEvent): void {
    const idx = this.recent.findIndex((e) => e.id === event.id);
    if (idx >= 0) this.recent[idx] = event;
    // Re-broadcast so the live timeline reflects the change (for example a
    // voice segment whose transcript just finished). The store upserts by id.
    if (this.current) {
      broadcast({
        kind: 'event/tick',
        event,
        counts: this.current.counts,
      });
    }
  }

  // --------------------------------------------------------------------------
  // Lifecycle: start / adopt / stop / pause / resume
  // --------------------------------------------------------------------------

  private async start(
    tabId: number,
    settingsOverride?: Partial<CaptureSettings>,
  ): Promise<{ ok: boolean; session?: Session; error?: string }> {
    if (this.current) {
      return { ok: false, error: 'A session is already recording.' };
    }

    const defaults = await this.loadDefaultSettings();
    const settings: CaptureSettings = {
      ...makeDefaultSettings(),
      ...defaults,
      ...(settingsOverride ?? {}),
    };

    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (e) {
      return { ok: false, error: `Cannot access tab ${tabId}: ${errMessage(e)}` };
    }

    const now = Date.now();
    const primary: TabInfo = {
      tabId,
      url: this.cleanUrl(tab.url ?? '', settings),
      title: tab.title ?? '',
      role: 'primary',
      attached: false,
      attachedAt: now,
    };
    const session: Session = {
      id: newId('ses'),
      name: sessionNameFor(tab, now),
      startedAt: now,
      initialUrl: this.cleanUrl(tab.url ?? '', settings),
      tabs: [primary],
      settings,
      status: 'recording',
      counts: {},
      assetBytes: 0,
    };

    // Prime in-memory state before capture can fire.
    this.current = session;
    this.lastStopped = null;
    this.resumedDuringMarkup = false;
    this.sessionStartEpoch = now;
    this.paused = false;
    this.micOn = false;
    this.videoOn = false;
    this.annotating = false;
    this.pointing = false;
    this.recent = [];
    this.lastActiveSessionTab = tabId;
    this.lastAnnotationShot = undefined;
    this.lastError = undefined;
    this.writer = new EventWriter();
    this.network.reset();
    this.console.reset();
    this.screenshots.reset();

    await createSession(session);

    // Attach the debugger for deep capture (network / console / screenshots).
    // A failure here (DevTools open on the tab, another debugger such as an
    // automation harness already attached, or a restricted page) does NOT abort
    // the session — we degrade gracefully: interaction, navigation, marker,
    // note, voice, annotation and file capture all still work; only the
    // CDP-backed streams are unavailable. The gap is recorded as a loud
    // session-note so the report is honest about it.
    let degradedReason: string | undefined;
    try {
      await this.dbg.attach(tabId);
      primary.attached = true;
      primary.attachedAt = Date.now();
    } catch (e) {
      degradedReason = errMessage(e);
      this.lastError = degradedReason;
    }

    this.multitab.start();
    this.registerNavListeners();
    this.startHeartbeat();

    await this.ensureContentScripts(tabId);
    await sendToTab(tabId, { kind: 'content/setActive', active: true, hoverDwellMs: session.settings.hoverDwellMs, pageCapture: !this.paused });
    await this.persistSession();
    this.broadcastState();

    // Always begin with a screenshot of the starting page, regardless of the
    // screenshot policy. Best-effort: silently skipped if deep capture is
    // unavailable (no debugger attached).
    if (!degradedReason) {
      await this.screenshots.capture(tabId, 'nav', 'Session start');
    }

    if (!degradedReason && this.dbg instanceof PageCaptureSource) {
      this.recordEvent({
        type: 'session-note',
        tabId,
        payload: {
          kind: 'info',
          text: PAGE_CAPTURE_NOTE,
        },
      });
    }

    if (degradedReason) {
      this.recordEvent({
        type: 'session-note',
        tabId,
        payload: {
          kind: 'warning',
          text:
            this.dbg instanceof PageCaptureSource
              ? `Capture incomplete: ${degradedReason}. Interactions, navigation, voice, annotations and files are still being recorded.`
              : `Deep capture unavailable (network/console/screenshots off): ${degradedReason}. Interactions, navigation, voice, annotations and files are still being recorded.`,
        },
      });
    }

    // From-start captures (Record dropdown switches). Owned here rather than by
    // the panel: sequential (video, then mic) so the two never race offscreen
    // setup, state broadcasts stay authoritative, and it works even if the
    // panel goes away mid-start. Failures warn, never fail the session.
    void this.startOptionalCaptures();

    return { ok: true, session };
  }

  /** Turn on video and/or mic per the persisted from-start switches. */
  private async startOptionalCaptures(): Promise<void> {
    let prefs: Record<string, unknown> = {};
    try {
      prefs = await chrome.storage.local.get([
        STORAGE_KEYS.videoFromStart,
        STORAGE_KEYS.micFromStart,
      ]);
    } catch {
      return;
    }
    if (prefs[STORAGE_KEYS.videoFromStart] === true && this.current) {
      try {
        await this.setVideo(true);
      } catch (e) {
        this.recordEvent({
          type: 'session-note',
          payload: {
            kind: 'warning',
            text: `Video capture could not start: ${errMessage(e)}`,
          },
        });
      }
    }
    if (prefs[STORAGE_KEYS.micFromStart] === true && this.current && !this.micOn) {
      try {
        await this.setMic(true);
      } catch (e) {
        this.recordEvent({
          type: 'session-note',
          payload: {
            kind: 'warning',
            text: `Microphone could not start: ${errMessage(e)}`,
          },
        });
      }
    }
  }

  /** Follow the user into a tab the app opened. Errors are swallowed w/ a note. */
  private async adopt(
    tabId: number,
    openerTabId?: number,
    urlHint?: string,
  ): Promise<void> {
    const session = this.current;
    if (!session) return;
    if (this.isSessionTab(tabId)) return;

    // Only follow into real web pages. chrome://, chrome-extension://, about:,
    // devtools:, view-source: and the like can't be debugged and aren't part of
    // the app being recorded — attaching there only produces a failed attach.
    // `||` (not `??`) on purpose: a brand-new tab reports url === '' while its
    // navigation is still pending, so fall through to pendingUrl and then to
    // the urlHint from onCreatedNavigationTarget (noopener tabs never learn
    // their opener, but the nav-target event carries the destination URL).
    let tab: chrome.tabs.Tab | undefined;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      tab = undefined;
    }
    const url = tab?.url || tab?.pendingUrl || urlHint || '';
    if (!/^https?:\/\//i.test(url)) return;

    try {
      const now = Date.now();
      const info: TabInfo = {
        tabId,
        url: this.cleanUrl(url),
        title: tab?.title ?? '',
        openerTabId,
        role: 'adopted',
        attached: false,
        attachedAt: now,
      };

      // Deep capture is best-effort, mirroring start(): a failed attach (DevTools
      // open, automation CDP holding the tab, …) must not stop us following the
      // tab — interactions and navigation still record via content scripts.
      let degradedReason: string | undefined;
      try {
        await this.dbg.attach(tabId);
        info.attached = true;
        info.attachedAt = Date.now();
      } catch (e) {
        degradedReason = errMessage(e);
      }

      session.tabs.push(info);

      await this.ensureContentScripts(tabId);
      await sendToTab(tabId, { kind: 'content/setActive', active: true, hoverDwellMs: session.settings.hoverDwellMs, pageCapture: !this.paused });
      if (this.pointing) await sendToTab(tabId, {kind:'content/point-annotate',on:true});
      this.recordEvent({
        type: 'tab-opened',
        tabId,
        payload: { url: info.url, title: info.title, openerTabId },
      });
      if (degradedReason) {
        this.recordEvent({
          type: 'session-note',
          tabId,
          payload: {
            kind: 'warning',
            text: `Followed new tab ${tabId} but deep capture unavailable there: ${degradedReason}. Interactions and navigation are still being recorded.`,
          },
        });
      }
      await this.persistSession();
      this.broadcastState();
    } catch (e) {
      this.recordEvent({
        type: 'session-note',
        tabId,
        payload: { kind: 'warning', text: `Failed to adopt tab ${tabId}: ${errMessage(e)}` },
      });
    }
  }

  private async stop(): Promise<{ ok: boolean }> {
    const session = this.current;
    if (!session) return { ok: false };

    session.status = 'stopping';
    this.broadcastState();

    // Don't trust the in-memory flags: rehydrate() forces micOn/videoOn off
    // after a SW restart while the offscreen document (which survives
    // restarts) may still be recording. If it exists, flush both recorders
    // unconditionally — video BEFORE mic, and only close the document after
    // both stop handshakes, so no in-flight segment is killed.
    if (this.videoOn || this.micOn || (await this.mayHaveAudioHost())) {
      await this.sendToOffscreen({ kind: 'video/stop' });
      await this.sendToOffscreen({ kind: 'audio/stop' });
      this.videoOn = false;
      this.micOn = false;
      this.micStreaming = false;
      await this.closeOffscreen().catch(() => {});
    }

    // Emit any still-open websockets (e.g. a chat socket) WITH their accumulated
    // frames before we detach — otherwise the conversation is lost.
    this.network.flushOpen();

    await this.writer?.flush().catch(() => {});
    this.writer?.dispose();

    for (const t of this.dbg.attachedTabs()) {
      await this.dbg.detach(t).catch(() => {});
    }
    if (this.dbg instanceof PageCaptureSource) await this.dbg.clearIfIdle();
    this.multitab.stop();
    this.unregisterNavListeners();
    this.stopHeartbeat();

    for (const t of session.tabs) {
      await sendToTab(t.tabId, { kind: 'content/setActive', active: false });
      t.attached = false;
    }

    session.endedAt = Date.now();
    session.status = 'stopped';
    await updateSession(session);

    this.current = null;
    this.dictationTarget = undefined;
    this.closedDictation = undefined;
    this.dictationJobs.clear();
    this.pageKeyterms = [];
    this.vocabularyCache.clear();
    // Keep the just-stopped session visible in AppState so the side panel lands
    // on the post-stop review (summary + transcription + export) instead of the
    // idle screen. The panel drops it once the user hits "Done"; a new
    // recording clears it in start().
    this.lastStopped = session;
    this.writer = null;
    this.paused = false;
    this.micOn = false;
    this.videoOn = false;
    this.annotating = false;
    this.pointing = false;
    this.lastError = undefined;
    this.broadcastState();

    // Open the rendered report in a new tab so the user sees the result.
    if ((session.counts && Object.keys(session.counts).length > 0) || session.assetBytes > 0) {
      void this.openInRecordedWindow(`${chrome.runtime.getURL('share.html')}?session=${session.id}`, session);
    }

    // Queue missing transcripts and name from available evidence without delaying the report.
    void this.transcribePending(session.id).catch(() => {}).then(async () => {
      const renamed = await nameRecordedSession(session);
      if (!renamed) return;
      if (this.lastStopped?.id === renamed.id) this.lastStopped = renamed;
      broadcast({ kind: 'session/updated', session: renamed });
      this.broadcastState();
    }).catch(() => { /* The original page-based name remains usable offline. */ });

    return { ok: true };
  }

  private async pause(): Promise<{ ok: boolean }> {
    const session = this.current;
    if (!session) return { ok: false };
    this.paused = true;
    await this.setPointing(false);
    session.status = 'paused';
    this.setPageCapture(false);
    // Screenshots already queued (Safari spaces them out) must not show what
    // happens after Pause; ones the user asks for while paused still work.
    if (this.dbg instanceof PageCaptureSource) this.dbg.dropQueuedScreenshots();
    this.screenshots.cancelPending();
    // The offscreen doc may still be recording even when the flags are off
    // (rehydrate() resets them after a SW restart); pause/resume no-op when
    // the respective recorder is idle, so send unconditionally if it exists.
    if (this.micOn || this.videoOn || (await this.mayHaveAudioHost())) {
      void this.sendToOffscreen({ kind: 'audio/pause' });
      void this.sendToOffscreen({ kind: 'video/pause' });
    }
    await this.persistSession();
    this.broadcastState();
    return { ok: true };
  }

  private async resume(): Promise<{ ok: boolean }> {
    const session = this.current;
    if (!session) return { ok: false };
    this.paused = false;
    session.status = 'recording';
    // Pages loaded while paused were told capture is off; switch every session
    // tab back on (a no-op for tabs that already are). Skipped while the markup
    // editor is open, which owns the page's input.
    if (this.annotating) {
      this.resumedDuringMarkup = true;
    } else {
      for (const t of session.tabs) {
        void sendToTab(t.tabId, { kind: 'content/setActive', active: true, hoverDwellMs: session.settings.hoverDwellMs, pageCapture: !this.paused });
      }
    }
    this.setPageCapture(true);
    if (this.micOn) void this.sendToOffscreen({ kind: 'audio/resume' });
    if (this.videoOn) await this.resumeVideo();
    await this.persistSession();
    this.broadcastState();
    return { ok: true };
  }

  /**
   * Restart video capture after a session resume. The paused recorder's stream
   * is dead (tabCapture streams end when their recorder stops), so a FRESH
   * stream id must be minted right before the offscreen doc re-acquires it.
   * Failure degrades to "video off" with a loud session note, never an error.
   */
  private async resumeVideo(): Promise<void> {
    try {
      const tabId = await this.activeSessionTabId();
      if (tabId < 0) throw new Error('No session tab to capture.');
      const streamId = await this.getTabStreamId(tabId);
      const res = await this.sendToOffscreen({
        kind: 'video/resume',
        streamId,
        // Tab audio is captured by default; acquireStream falls back to
        // video-only when the tab has no capturable audio.
        audio: true,
      });
      if (!res || !res.ok) {
        throw new Error((res && res.error) || 'Video capture did not resume.');
      }
    } catch (e) {
      this.videoOn = false;
      this.recordEvent({
        type: 'session-note',
        payload: {
          kind: 'warning',
          text: `Video recording could not resume: ${errMessage(e)}`,
        },
      });
    }
  }

  // --------------------------------------------------------------------------
  // CDP detach + tab lifecycle
  // --------------------------------------------------------------------------

  private onDebuggerDetach(tabId: number, reason: string): void {
    const session = this.current;
    if (!session) return;

    const info = session.tabs.find((t) => t.tabId === tabId);
    if (info) {
      info.attached = false;
      info.detachedAt = Date.now();
    }
    this.recordEvent({
      type: 'session-note',
      tabId,
      payload: { kind: 'detach', text: `Debugger detached from tab ${tabId} (${reason}).` },
    });

    // Keep the session alive even if nothing is attached — just note it.
    if (!session.tabs.some((t) => t.attached)) {
      this.recordEvent({
        type: 'session-note',
        payload: {
          kind: 'warning',
          text: 'All tabs are detached; recording continues but capture is paused until re-attach.',
        },
      });
    }
    void this.persistSession();
    this.broadcastState();
  }

  private onTabActivated(tabId: number): void {
    const session = this.current;
    if (!session) return;
    if (!this.isSessionTab(tabId)) return;

    const from = this.lastActiveSessionTab;
    this.lastActiveSessionTab = tabId;

    // Only record a switch when moving between two session tabs.
    if (from !== undefined && from !== tabId && this.isSessionTab(from)) {
      const info = session.tabs.find((t) => t.tabId === tabId);
      this.recordEvent({
        type: 'tab-switch',
        tabId,
        payload: {
          fromTabId: from,
          toTabId: tabId,
          toUrl: info?.url,
          toTitle: info?.title,
        },
      });
    }
  }

  private onTabClosed(tabId: number): void {
    const session = this.current;
    if (!session) return;
    const info = session.tabs.find((t) => t.tabId === tabId);
    if (!info) return;

    info.attached = false;
    info.detachedAt = Date.now();
    // The debugger reports its own detach; the page hook can't.
    if (this.dbg instanceof PageCaptureSource) void this.dbg.detach(tabId);
    this.recordEvent({
      type: 'tab-closed',
      tabId,
      payload: { url: info.url, title: info.title },
    });
    // Closing the tab manual actions target (screenshot/annotation) must re-point
    // that target, or those actions silently fail against a dead tab id.
    if (this.lastActiveSessionTab === tabId) {
      void this.switchBackAfterClose(tabId, info);
    }
    void this.persistSession();
    this.broadcastState();
  }

  /**
   * After the active session tab closes, re-point `lastActiveSessionTab` at the
   * tab Chrome revealed (recording the tab-switch if it is a session tab), or
   * silently at the opener/primary/any surviving session tab otherwise.
   *
   * Chrome does not guarantee onRemoved/onActivated ordering, so this is written
   * to be order-agnostic: if tabs.onActivated already re-pointed the target (and
   * recorded the switch), the re-check after the await bails out; if this method
   * wins the race instead, onTabActivated's `from !== tabId` guard suppresses
   * its duplicate event.
   */
  private async switchBackAfterClose(
    closedTabId: number,
    info: TabInfo,
  ): Promise<void> {
    const session = this.current;
    if (!session) return;

    let revealed: chrome.tabs.Tab | undefined;
    try {
      [revealed] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    } catch {
      revealed = undefined;
    }

    // onTabActivated handled the reveal while we awaited — nothing to do.
    if (this.lastActiveSessionTab !== closedTabId) return;

    const revealedId = revealed?.id;
    if (revealedId !== undefined && this.isSessionTab(revealedId)) {
      this.lastActiveSessionTab = revealedId;
      const to = session.tabs.find((t) => t.tabId === revealedId);
      this.recordEvent({
        type: 'tab-switch',
        tabId: revealedId,
        payload: {
          fromTabId: closedTabId,
          toTabId: revealedId,
          toUrl: to?.url,
          toTitle: to?.title,
        },
      });
      return;
    }

    // The user landed on a non-session tab (or nothing is focused, e.g. a whole
    // window closed). Re-point silently — no fake tab-switch event — to the
    // first still-existing candidate: opener, then primary, then any session tab.
    const primary = session.tabs.find((t) => t.role === 'primary');
    const candidates = [
      info.openerTabId,
      primary?.tabId,
      ...session.tabs.map((t) => t.tabId),
    ].filter(
      (id): id is number => id !== undefined && id !== closedTabId,
    );
    for (const id of candidates) {
      try {
        await chrome.tabs.get(id);
        this.lastActiveSessionTab = id;
        return;
      } catch {
        /* tab gone too — try the next candidate */
      }
    }
    this.lastActiveSessionTab = undefined;
  }

  // --------------------------------------------------------------------------
  // Navigation (chrome.webNavigation) — nav + spa-route capture
  // --------------------------------------------------------------------------

  private readonly onNavCommitted = (
    details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  ): void => {
    if (details.frameId !== 0) return;
    if (!this.isSessionTab(details.tabId)) return;
    // Keep the registry current so tab-switch/tab-closed events report where the
    // tab actually is, not where it was at adopt time (noopener tabs adopt with
    // only a hint URL, before the navigation commits).
    const info = this.current?.tabs.find((t) => t.tabId === details.tabId);
    const url = this.cleanUrl(details.url);
    if (info) info.url = url;
    this.recordEvent({
      type: 'nav',
      tabId: details.tabId,
      payload: { url, transitionType: details.transitionType },
    });
    if (this.dbg instanceof PageCaptureSource) void this.noteUncapturedPage(details.tabId, details.url);
  };

  /**
   * Open a page next to the recorded tabs. Without it, Safari puts it in the
   * focused window, which is the small recorder window when Stop was pressed
   * there.
   */
  private async openInRecordedWindow(url: string, session: Session): Promise<void> {
    for (const t of [...session.tabs].reverse()) {
      try {
        const { windowId } = await chrome.tabs.get(t.tabId);
        const win = await chrome.windows.get(windowId);
        if (win.type !== 'normal') continue;
        await chrome.tabs.create({ url, windowId });
        await chrome.windows.update(windowId, { focused: true }).catch(() => {});
        return;
      } catch {
        /* tab or window gone: try the next */
      }
    }
    await chrome.tabs.create({ url }).catch(() => {});
  }

  /** Page hook ids noted as uncaptured, per session: `${tabId} ${origin}`. */
  private uncapturedNoted = { sessionId: '', keys: new Set<string>() };

  /**
   * Safari: the page hook runs only on http(s) pages the extension may access.
   * Say once per tab and site when a session tab loads one it can't capture,
   * since nothing else would show the gap.
   */
  private async noteUncapturedPage(tabId: number, rawUrl: string): Promise<void> {
    const sessionId = this.current?.id;
    if (!sessionId) return;
    let origin: string;
    let why: string;
    try {
      const u = new URL(rawUrl);
      origin = u.origin === 'null' ? u.protocol : u.origin;
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        why = 'the page hook only runs on web pages';
      } else if (!(await chrome.permissions.contains({ origins: [`${u.origin}/*`] }).catch(() => true))) {
        why = 'Session Recorder is not allowed on this site in Safari';
      } else {
        return;
      }
    } catch {
      return;
    }
    if (this.uncapturedNoted.sessionId !== sessionId) this.uncapturedNoted = { sessionId, keys: new Set() };
    const key = `${tabId} ${origin}`;
    if (this.uncapturedNoted.keys.has(key) || this.current?.id !== sessionId) return;
    this.uncapturedNoted.keys.add(key);
    this.recordEvent({
      type: 'session-note',
      tabId,
      payload: { kind: 'warning', text: `Network and console were not captured on ${origin} (${why}).` },
    });
  }

  private readonly onHistoryStateUpdated = (
    details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  ): void => {
    if (details.frameId !== 0) return;
    if (!this.isSessionTab(details.tabId)) return;
    this.recordEvent({
      type: 'spa-route',
      tabId: details.tabId,
      payload: { url: this.cleanUrl(details.url), method: 'pushState' },
    });
  };

  private readonly onReferenceFragmentUpdated = (
    details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  ): void => {
    if (details.frameId !== 0) return;
    if (!this.isSessionTab(details.tabId)) return;
    this.recordEvent({
      type: 'spa-route',
      tabId: details.tabId,
      payload: { url: this.cleanUrl(details.url), method: 'replaceState' },
    });
  };

  private registerNavListeners(): void {
    if (this.navRegistered) return;
    this.navRegistered = true;
    // Safari has onCommitted only; addListener on a missing event would throw.
    const nav = chrome.webNavigation;
    addListenerIfPresent(nav?.onCommitted, this.onNavCommitted);
    addListenerIfPresent(nav?.onHistoryStateUpdated, this.onHistoryStateUpdated);
    addListenerIfPresent(nav?.onReferenceFragmentUpdated, this.onReferenceFragmentUpdated);
  }

  private unregisterNavListeners(): void {
    if (!this.navRegistered) return;
    this.navRegistered = false;
    const nav = chrome.webNavigation;
    removeListenerIfPresent(nav?.onCommitted, this.onNavCommitted);
    removeListenerIfPresent(nav?.onHistoryStateUpdated, this.onHistoryStateUpdated);
    removeListenerIfPresent(nav?.onReferenceFragmentUpdated, this.onReferenceFragmentUpdated);
  }

  // --------------------------------------------------------------------------
  // Message dispatch
  // --------------------------------------------------------------------------

  /**
   * Test-only entry point: drive the real message dispatcher directly, without
   * a live extension view. Used by the Playwright E2E suite (via a service-worker
   * `evaluate`) so recording can be started against an explicit tab id — which
   * also sidesteps the chrome.debugger/automation-CDP conflict by exercising the
   * graceful degraded path. Not reachable from web pages.
   */
  dispatchForTest(msg: RequestMessage, senderTabId?: number): Promise<unknown> {
    const sender = {
      tab:
        senderTabId !== undefined
          ? ({ id: senderTabId } as chrome.tabs.Tab)
          : undefined,
    } as chrome.runtime.MessageSender;
    return Promise.resolve(this.handleMessage(msg, sender));
  }

  private async handleMessage(
    msg: RequestMessage,
    sender: chrome.runtime.MessageSender,
  ): Promise<unknown> {
    switch (msg.kind) {
      // --- session lifecycle ---
      case 'session/start':
        return this.start(msg.tabId, msg.settings);
      case 'session/stop':
        return this.stop();
      case 'session/pause':
        return this.pause();
      case 'session/resume':
        return this.resume();
      case 'session/getState':
        return this.buildState();

      // --- session data ---
      case 'session/list':
        await this.storageReady;
        return { sessions: await listSessions() };
      case 'session/get':
        return { session: (await getSession(msg.sessionId)) ?? null };
      case 'session/delete': {
        if (this.current?.id === msg.sessionId) await this.stop();
        await deleteSession(msg.sessionId);
        return { ok: true };
      }
      case 'session/rename': {
        const s = await getSession(msg.sessionId);
        if (s) {
          s.name = msg.name;
          await updateSession(s);
          if (this.lastStopped?.id === s.id) this.lastStopped = s;
          broadcast({ kind: 'session/updated', session: s });
          const cur = this.current;
          if (cur && cur.id === s.id) {
            cur.name = msg.name;
            this.broadcastState();
          }
        }
        return { ok: true };
      }

      // --- capture (content -> bg) ---
      case 'capture/event': {
        const raw = { ...msg.event, tabId: msg.event.tabId ?? sender.tab?.id };
        this.recordEvent(raw);
        return { ok: true };
      }
      case 'capture/fileBlob':
        return this.handleFileBlob(msg.event, msg.dataUrl, sender);
      case 'dev/check': {
        if (!SAFARI_CHECK) return { ok: false, error: 'not a check build' };
        // Only the local fixture's top frame may drive a check, and only the
        // session it started.
        const tabId = sender.tab?.id;
        if (tabId === undefined || sender.frameId !== 0 || !isCheckPage(sender.tab?.url ?? sender.url)) {
          return { ok: false, error: 'not the check page' };
        }
        if (msg.op === 'count') return { ok: true, sessions: (await listSessions()).length };
        if (msg.op === 'start') {
          if (this.current) return { ok: false, error: 'a session is already recording' };
          const res = await this.start(tabId);
          this.checkSessionId = res.session?.id;
          return res;
        }
        if (msg.op === 'stop') {
          if (!this.checkSessionId || this.current?.id !== this.checkSessionId) return { ok: false, error: 'not the check session' };
          return this.stop();
        }
        const id = this.checkSessionId;
        if (!id || this.lastStopped?.id !== id) return { ok: false, error: 'no stopped check session' };
        this.checkSessionId = undefined;
        await this.writer?.flush().catch(() => {});
        const events = await getEvents(id);
        return { ok: true, events: events.map(summarizeEvent) };
      }
      case 'page/records': {
        const tabId = sender.tab?.id;
        if (this.dbg instanceof PageCaptureSource && tabId !== undefined && this.isSessionTab(tabId)) {
          this.dbg.ingest(tabId, msg.records, sender.frameId ?? 0);
        }
        return { ok: true };
      }

      // --- content handshake / annotation ---
      case 'content/hello': {
        const tabId = sender.tab?.id;
        const active =
          !!this.current && tabId !== undefined && this.isSessionTab(tabId);
        return { active: active && !this.paused, annotating: this.annotating, pointing: this.pointing && !this.paused, micOn: this.micOn };
      }
      case 'dictation/focus': {
        const tabId = sender.tab?.id;
        if (!this.current || this.paused || !this.pointing || tabId === undefined || !this.isSessionTab(tabId)) return { ok: false, micOn: this.micOn };
        const target = { tabId, id: msg.id, since: Date.now() - this.sessionStartEpoch, sessionId: this.current.id };
        this.setDictationTarget(target);
        this.vocabularyReady = this.prepareVocabulary(msg.context, target).catch(() => {});
        return { ok: true, micOn: this.micOn };
      }
      case 'dictation/blur':
        if (this.dictationTarget?.id === msg.id && this.dictationTarget.tabId === sender.tab?.id) this.setDictationTarget(undefined);
        return { ok: true };
      case 'dictation/mic': {
        if (!this.current || !this.pointing || sender.tab?.id !== this.dictationTarget?.tabId) return { ok: false, micOn: this.micOn };
        const config = await this.loadTranscriptionConfig();
        if (msg.on && !config) return { ok: false, micOn: this.micOn, error: 'Set up a transcription provider in Settings → Transcription to dictate comments.' };
        // Page vocabulary improves dictation but must not hold up the mic (it
        // reaches the recorder when ready).
        try { if (msg.on) await Promise.race([this.vocabularyReady, new Promise((r) => setTimeout(r, 3000))]); await this.setMic(msg.on); return { ok: this.micOn === msg.on, micOn: this.micOn, error: this.lastError }; }
        catch (error) { return { ok: false, micOn: this.micOn, error: errMessage(error) }; }
      }
      case 'annotation/exit':
        return this.handleAnnotationExit(
          msg.shapes,
          msg.viewport,
          msg.image,
          sender,
        );

      // --- manual capture actions ---
      case 'screenshot/capture': {
        const tabId = await this.activeSessionTabId();
        if (tabId >= 0) await this.screenshots.capture(tabId, 'manual');
        return { ok: true };
      }
      case 'marker/add':
        this.addMarker(msg.name);
        return { ok: true };
      case 'note/add':
        this.recordEvent({ type: 'note', payload: { text: msg.text } });
        return { ok: true };
      case 'point-annotation/toggle':
        return this.setPointing(msg.on ?? !this.pointing);
      case 'point-annotation/save':
        return this.savePointAnnotation(msg, sender);
      case 'annotation/toggle': {
        const annotating = await this.toggleAnnotation();
        return { ok: true, annotating };
      }
      case 'file/attach':
        return this.handleFileAttach(msg);

      // --- voice ---
      case 'mic/toggle': {
        try {
          await this.setMic(msg.on);
          return { ok: true, micOn: this.micOn };
        } catch (e) {
          return { ok: false, micOn: this.micOn, error: errMessage(e) };
        }
      }

      // --- tab video ---
      case 'video/toggle': {
        try {
          await this.setVideo(msg.on);
          return { ok: true, videoOn: this.videoOn };
        } catch (e) {
          return { ok: false, videoOn: this.videoOn, error: errMessage(e) };
        }
      }
      case 'transcription/retry': {
        const events = await getEvents(msg.sessionId);
        const ev = events.find(
          (e) => e.id === msg.eventId && e.type === 'voice-segment',
        );
        if (ev && !this.transcribing.has(`${msg.sessionId}/${ev.id}`)) {
          const payload = prepareTranscriptionRetry(ev.payload as VoiceSegmentPayload);
          const retry = { ...ev, payload } as SessionEvent;
          if (payload !== ev.payload) await appendEvents([retry]);
          this.enqueueTranscription(retry, msg.sessionId);
        }
        return { ok: true };
      }

      // --- audio / video segments (offscreen -> bg) ---
      case 'audio/segment':
        return this.handleAudioSegment(msg);
      case 'video/segment':
        return this.handleVideoSegment(msg);
      case 'audio/level':
        broadcast({ kind: 'mic/level', level: msg.level });
        return { ok: true };

      // --- live streaming transcription (offscreen -> bg) ---
      case 'transcript/final':
        return this.handleTranscriptFinal(msg);
      case 'transcript/interim':
        this.routeDictation(msg.sessionId, msg.text, false, msg.tStart);
        broadcast({ kind: 'transcript/live', text: msg.text, final: false });
        return { ok: true };
      case 'audio/streamEnded':
        // Audio saved from now on has no live transcripts: transcribe it as batch.
        if (this.current?.id === msg.sessionId) this.micStreaming = false;
        return { ok: true };
      case 'transcript/error': {
        const target = this.dictationTarget;
        if (target && target.sessionId === msg.sessionId) void sendToTab(target.tabId, { kind: 'content/dictation-status', id: target.id, pending: false, error: msg.error });
        return { ok: true };
      }

      // --- audio/video control echoes (bg -> offscreen); harmless no-op here ---
      case 'audio/keyterms':
      case 'audio/start':
      case 'audio/pause':
      case 'audio/resume':
      case 'audio/stop':
      case 'audio/dictation':
      case 'video/start':
      case 'video/pause':
      case 'video/resume':
      case 'video/stop':
        return { ok: true };

      // --- data reads ---
      case 'events/get':
        return { events: await getEvents(msg.sessionId) };
      case 'assets/getMeta':
        return { assets: await getAssetsMeta(msg.sessionId) };

      // --- export / storage ---
      case 'export/estimate': {
        const session = await getSession(msg.sessionId);
        if (!session) return { estimates: [] };
        const events = await getEvents(msg.sessionId);
        const assets = await getAssetsMeta(msg.sessionId);
        return { estimates: estimateForLevels(events, assets, session) };
      }
      case 'storage/estimate':
        return storageEstimate();

      default:
        return { ok: false, error: `Unhandled message: ${(msg as { kind: string }).kind}` };
    }
  }

  private async handleFileBlob(
    event: RawEvent,
    dataUrl: string,
    sender: chrome.runtime.MessageSender,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.current) return { ok: false, error: 'No active session.' };
    const p = event.payload as FilePayload;
    const blob = await dataUrlToBlob(dataUrl);

    // Enforce the session's configured file cap here (the content script only
    // applies a coarse client-side guard). Oversized files are recorded as
    // metadata only — no blob stored.
    const cap = this.current.settings.fileCapBytes;
    if (blob.size > cap) {
      this.recordEvent({
        type: 'file-captured',
        tabId: event.tabId ?? sender.tab?.id,
        payload: { ...p, size: blob.size, metadataOnly: true, assetId: undefined },
      });
      return { ok: true };
    }

    const asset = await this.putAssetBlob('file', blob, p.mime);
    this.recordEvent({
      type: 'file-captured',
      tabId: event.tabId ?? sender.tab?.id,
      payload: { ...p, assetId: asset.id, size: asset.size },
    });
    return { ok: true };
  }

  private async handleFileAttach(msg: {
    fileName: string;
    mime: string;
    dataUrl: string;
    note?: string;
  }): Promise<{ ok: boolean; error?: string }> {
    if (!this.current) return { ok: false, error: 'No active session.' };
    const blob = await dataUrlToBlob(msg.dataUrl);
    const asset = await this.putAssetBlob('file', blob, msg.mime);
    this.recordEvent({
      type: 'file-attached',
      payload: {
        assetId: asset.id,
        fileName: msg.fileName,
        mime: msg.mime,
        size: asset.size,
        note: msg.note,
      },
    });
    return { ok: true };
  }

  private async handleAnnotationExit(
    shapes: unknown,
    viewport: { w: number; h: number },
    image: string | undefined,
    sender: chrome.runtime.MessageSender,
  ): Promise<{ ok: boolean }> {
    this.annotating = false;
    broadcast({ kind: 'annotation/state', annotating: false });

    // Resume interaction capture in the tab (the editor tore itself down). Use
    // setActive, NOT content/annotate{on:false}: the latter is also handled by
    // the annotation script and, arriving asynchronously, would race with and
    // close the *next* annotation's editor.
    const st = sender.tab?.id;
    if (st !== undefined && this.isSessionTab(st)) {
      void sendToTab(st, {
        kind: 'content/setActive',
        active: true,
        hoverDwellMs: this.current?.settings.hoverDwellMs,
        pageCapture: !this.paused,
      });
    }
    // Resumed while this editor was open: the other session tabs were left as
    // the pause set them (pages loaded meanwhile inactive). Switch them on now.
    if (this.resumedDuringMarkup && !this.paused) {
      this.resumedDuringMarkup = false;
      for (const t of this.current?.tabs ?? []) {
        if (t.tabId === st) continue;
        void sendToTab(t.tabId, { kind: 'content/setActive', active: true, hoverDwellMs: this.current?.settings.hoverDwellMs, pageCapture: true });
      }
    }

    const shapeList: AnnotationShape[] = Array.isArray(shapes)
      ? (shapes as AnnotationShape[])
      : [];

    // Cancel: the editor closed without an image. Just reset state, no event.
    if (!image) {
      this.broadcastState();
      return { ok: true };
    }

    const senderTab = sender.tab?.id;
    const tabId =
      senderTab !== undefined && this.isSessionTab(senderTab)
        ? senderTab
        : await this.activeSessionTabId();

    // The editor sends the finished annotated image; store it as the screenshot
    // asset for this annotation (no second capture needed).
    let screenshotAssetId: string | undefined;
    try {
      const blob = await dataUrlToBlob(image);
      const asset = await this.putAssetBlob('screenshot', blob, blob.type);
      screenshotAssetId = asset.id;
    } catch {
      /* if the image fails to decode, record the shapes without an image */
    }

    const payload: AnnotationPayload = {
      shapes: shapeList,
      screenshotAssetId,
      viewport,
    };
    this.recordEvent({
      type: 'annotation',
      tabId: tabId >= 0 ? tabId : undefined,
      payload,
    });
    this.broadcastState();
    return { ok: true };
  }

  private async handleAudioSegment(msg: {
    sessionId: string;
    tStart: number;
    tEnd: number;
    dataUrl: string;
    mime: string;
  }): Promise<{ ok: boolean }> {
    const session = this.current;
    if (!session) return { ok: false };
    const blob = await dataUrlToBlob(msg.dataUrl);
    const asset = await this.putAssetBlob('audio', blob, msg.mime);

    if (this.micStreaming) {
      // Streaming mode: transcripts already arrived live as their own
      // voice-segment events. This is the full-session audio file — attach it to
      // the first streamed segment so it lands in the export; if there were no
      // transcripts, keep a bare audio-only segment.
      const attached = await this.attachAudioToSegment(session.id, asset.id, msg.tStart, msg.tEnd);
      if (!attached) {
        this.recordEvent({
          type: 'voice-segment',
          payload: {
            assetId: asset.id,
            tStart: msg.tStart,
            tEnd: msg.tEnd,
            transcript: null,
          },
        });
      }
      return { ok: true };
    }

    // Batch mode: create a voice-segment and transcribe it after the fact.
    // Segments rotate when a composer opens or closes, so each one belongs
    // wholly to narration or to one composer's dictation.
    const dictation = this.dictationAt(session.id, msg.tStart);
    const ev = this.recordEvent({
      type: 'voice-segment',
      payload: {
        assetId: asset.id,
        tStart: msg.tStart,
        tEnd: msg.tEnd,
        transcript: null,
        ...(dictation ? { dictation: true } : {}),
      },
    });
    if (!ev) return { ok: true };
    if (dictation) {
      this.dictationJobs.set(ev.id, dictation.id);
      this.sendDictationStatus(dictation.id);
    }
    this.enqueueTranscription(ev, session.id);
    return { ok: true };
  }

  /** Record a finished tab-video take as a video-segment event. */
  private async handleVideoSegment(msg: {
    sessionId: string;
    tStart: number;
    tEnd: number;
    assetId: string;
    size: number;
  }): Promise<{ ok: boolean }> {
    const session = this.current;
    if (!session) return { ok: false };
    // The offscreen document already wrote the blob to IndexedDB (a take is
    // unbounded in size and cannot cross runtime messaging); only book the
    // bytes and record the event here.
    session.assetBytes += msg.size;
    this.recordEvent({
      // Stamp the event at the moment the take BEGAN (like transcript/final)
      // so a minutes-long segment interleaves where it started, and the
      // exported video/NNN-mmss.webm name matches its report line.
      at: this.sessionStartEpoch + msg.tStart,
      type: 'video-segment',
      payload: { assetId: msg.assetId, tStart: msg.tStart, tEnd: msg.tEnd },
    });
    return { ok: true };
  }

  /** Record a live streaming transcript as a real-time voice-segment event. */
  private handleTranscriptFinal(msg: {
    sessionId: string;
    tStart: number;
    tEnd: number;
    text: string;
    words?: { word: string; t: number }[];
    provider: string;
  }): { ok: boolean } {
    const session = this.current;
    if (!session || session.id !== msg.sessionId) return { ok: false };
    this.routeDictation(msg.sessionId, msg.text, true, msg.tStart);
    const dictation = !!this.dictationAt(msg.sessionId, msg.tStart);
    this.recordEvent({
      // Stamp the event at the moment the utterance BEGAN so it interleaves into
      // the timeline next to what the user was doing/seeing as they said it.
      at: this.sessionStartEpoch + msg.tStart,
      type: 'voice-segment',
      payload: {
        tStart: msg.tStart,
        tEnd: msg.tEnd,
        transcript: msg.text,
        words: msg.words,
        streamed: true,
        provider: msg.provider,
        ...(dictation ? { dictation: true } : {}),
      },
    });
    broadcast({ kind: 'transcript/live', text: msg.text, final: true });
    return { ok: true };
  }

  /** Attach an audio asset to the first voice-segment that lacks one. */
  private async attachAudioToSegment(
    sessionId: string,
    assetId: string,
    tStart: number,
    tEnd: number,
  ): Promise<boolean> {
    await this.writer?.flush();
    const events = await getEvents(sessionId);
    // Prefer narration, so the report plays the audio beside it. A recording of
    // dictation alone keeps its audio on a dictation segment, which already has
    // its transcript and stays out of narration. Only transcripts spoken during
    // this audio file qualify (Safari saves live audio in several files).
    const unattached = events.filter(
      (e) =>
        e.type === 'voice-segment' &&
        !e.payload.assetId &&
        e.payload.tStart >= tStart - 1000 &&
        e.payload.tStart <= tEnd,
    );
    const target = unattached.find((e) => !isDictatedSpeech(e)) ?? unattached[0];
    if (!target || target.type !== 'voice-segment') return false;
    target.payload.assetId = assetId;
    await appendEvents([target]);
    return true;
  }

  // --------------------------------------------------------------------------
  // Commands (keyboard shortcuts)
  // --------------------------------------------------------------------------

  private async onCommand(command: string): Promise<void> {
    if (!this.current) return;
    if (command === 'toggle-annotation') {
      await this.toggleAnnotation();
    } else if (command === 'add-marker') {
      this.addMarker();
    }
  }

  private addMarker(name?: string): void {
    const count = this.current?.counts.marker ?? 0;
    this.recordEvent({
      type: 'marker',
      payload: { name: name ?? `Marker ${count + 1}` },
    });
  }

  private async setPointing(on: boolean): Promise<{ok:boolean; pointing:boolean; error?:string}> {
    if (on && (!this.current || this.paused)) return {ok:false, pointing:false, error:'Resume recording to annotate the page.'};
    if (on && this.annotating) {
      for (const tab of this.current!.tabs) await sendToTab(tab.tabId, {kind:'content/annotate',on:false});
      this.annotating = false;
    }
    this.pointing = on;
    if (!on) this.setDictationTarget(undefined);
    for (const tab of this.current?.tabs ?? []) await sendToTab(tab.tabId, {kind:'content/point-annotate',on});
    this.broadcastState();
    return {ok:true, pointing:on};
  }

  private async savePointAnnotation(msg: Extract<RequestMessage, {kind:'point-annotation/save'}>, sender: chrome.runtime.MessageSender): Promise<{ok:boolean;error?:string}> {
    const session = this.current;
    const tabId = sender.tab?.id;
    if (!session || this.paused || !this.pointing || tabId === undefined || !this.isSessionTab(tabId) || (sender.frameId ?? 0) !== 0) return {ok:false,error:'Resume recording and turn annotation on to add a comment.'};
    const text = msg.text?.trim().slice(0,4000);
    if (!text || !msg.rect || ![msg.rect.x,msg.rect.y,msg.rect.w,msg.rect.h,msg.viewport?.w,msg.viewport?.h].every(Number.isFinite) || msg.rect.w<=0 || msg.rect.h<=0 || msg.viewport.w<=0 || msg.viewport.h<=0) return {ok:false,error:'Select an element or area and enter a comment.'};
    const image = await this.captureTabImage(tabId).catch(()=>undefined);
    if (this.current !== session || this.paused) return {ok:false,error:'Recording ended before this comment was saved.'};
    let screenshotAssetId: string | undefined;
    if (image) {
      const blob = await dataUrlToBlob(image);
      if (this.current !== session || this.paused) return {ok:false,error:'Recording ended before this comment was saved.'};
      const asset = await this.putAssetBlob('screenshot',blob,blob.type);
      screenshotAssetId = asset.id;
    }
    if (this.current !== session || this.paused) return {ok:false,error:'Recording ended before this comment was saved.'};
    const payload: AnnotationPayload = {shapes:[{tool:'text', text, color:'#2f6df0', strokeWidth:2, rect:msg.rect, targetDescriptor:msg.descriptor}],screenshotAssetId,viewport:msg.viewport};
    this.recordEvent({type:'annotation',tabId,payload});
    await this.writer?.flush();
    this.broadcastState();
    return {ok:true};
  }

  private async toggleAnnotation(): Promise<boolean> {
    if (!this.current || this.paused) return false;
    if (this.pointing) await this.setPointing(false);
    this.annotating = !this.annotating;
    const tabId = await this.activeSessionTabId();
    if (tabId >= 0) {
      if (this.annotating) {
        // Freeze the current view and hand it to the editor to annotate. This
        // avoids drawing on a moving page and lets the editor work on a stable
        // image.
        const image = await this.captureTabImage(tabId).catch(() => undefined);
        await sendToTab(tabId, {
          kind: 'content/annotate',
          on: true,
          image,
        });
      } else {
        await sendToTab(tabId, { kind: 'content/annotate', on: false });
      }
    }
    broadcast({ kind: 'annotation/state', annotating: this.annotating });
    this.broadcastState();
    return this.annotating;
  }

  /** Grab the current tab view as a JPEG data URL (debugger, else tabs API). */
  private async captureTabImage(tabId: number): Promise<string | undefined> {
    if (this.dbg.isAttached(tabId)) {
      const { data } = await this.dbg.captureScreenshot(tabId, 90);
      return `data:image/jpeg;base64,${data}`;
    }
    try {
      const tab = await chrome.tabs.get(tabId);
      return await chrome.tabs.captureVisibleTab(tab.windowId, {
        format: 'jpeg',
        quality: 90,
      });
    } catch {
      return undefined;
    }
  }

  // --------------------------------------------------------------------------
  // Audio / video / offscreen
  // --------------------------------------------------------------------------

  private async prepareVocabulary(context: string, target: NonNullable<Orchestrator['dictationTarget']>): Promise<void> {
    const key = `${target.sessionId}:${context.slice(0, 6000)}`;
    let pending = this.vocabularyCache.get(key);
    if (!pending) {
      if (this.vocabularyCache.size >= 8) this.vocabularyCache.delete(this.vocabularyCache.keys().next().value!);
      pending = extractPageKeyterms(context).catch(() => []);
      this.vocabularyCache.set(key, pending);
    }
    const terms = await pending;
    if (this.current?.id !== target.sessionId || this.dictationTarget !== target) return;
    this.pageKeyterms = terms;
    if (this.micOn) await this.sendToOffscreen({ kind: 'audio/keyterms', keyterms: terms });
  }

  /**
   * Make `target` the composer that receives speech (undefined: none). Batch
   * capture starts a new segment at the boundary, so speech before and after a
   * composer opens is never mixed into one narration segment.
   */
  private setDictationTarget(target: DictationTarget | undefined): void {
    const previous = this.dictationTarget;
    if (previous === target) return;
    if (previous) this.closedDictation = { ...previous, until: Date.now() - this.sessionStartEpoch };
    this.dictationTarget = target;
    if (this.micOn && !this.micStreaming) void this.sendToOffscreen({ kind: 'audio/dictation', on: !!target }).catch(() => {});
  }

  /** The composer whose dictation window contains session time `t`, if any. */
  private dictationAt(sessionId: string, t: number | undefined): DictationTarget | undefined {
    if (t === undefined) return;
    const open = this.dictationTarget;
    if (open && open.sessionId === sessionId && t >= open.since) return open;
    const closed = this.closedDictation;
    if (closed && closed.sessionId === sessionId && t >= closed.since && t < closed.until) return closed;
  }

  /** Tell the open composer whether its speech is still being transcribed. */
  private sendDictationStatus(targetId: string, error?: string): void {
    const target = this.dictationTarget;
    if (target?.id !== targetId) return;
    const pending = [...this.dictationJobs.values()].includes(targetId);
    void sendToTab(target.tabId, { kind: 'content/dictation-status', id: targetId, pending, ...(error ? { error } : {}) });
  }

  private routeDictation(sessionId: string, text: string, final: boolean, tStart?: number): void {
    const target = this.dictationTarget;
    if (!target || this.paused || !this.pointing || target.sessionId !== sessionId || this.current?.id !== sessionId || tStart === undefined || tStart < target.since || !text.trim()) return;
    void sendToTab(target.tabId, { kind: 'content/dictation', id: target.id, segment: `${sessionId}:${tStart}`, text, final });
  }

  private async setMic(on: boolean): Promise<void> {
    if (on === this.micOn) return;
    if (on) {
      const session = this.current;
      if (!session) throw new Error('No active session to narrate.');
      // Chrome's offscreen document can't show the permission prompt, so a
      // visible page asks first. In Safari the recorder window hosts the
      // recorder and shows the prompt itself.
      if (capabilities.offscreen() && !(await this.isMicGranted())) {
        await this.requestMicPermission();
      }
      await this.ensureOffscreen();
      // Hand the transcription config to the offscreen doc so it can stream live
      // (Deepgram). Await the getUserMedia result: only claim the mic is on if
      // recording actually started.
      const config = await this.loadTranscriptionConfig();
      const res = await this.sendToOffscreen({
        kind: 'audio/start',
        sessionId: session.id,
        startedAt: this.sessionStartEpoch,
        transcription: config ? { ...config, keyterms: this.pageKeyterms } : null,
        dictating: !!this.dictationTarget,
      });
      if (res && res.ok) {
        this.micOn = true;
        this.micStreaming = res.streaming === true;
        this.lastError = undefined;
      } else {
        this.micOn = false;
        this.micStreaming = false;
        this.lastError =
          (res && res.error) || 'Could not start the microphone.';
        // The offscreen document is shared with video capture — only tear it
        // down when video isn't using it.
        if (!this.videoOn) await this.closeOffscreen().catch(() => {});
      }
    } else {
      // Await the stop handshake so the offscreen has emitted + delivered its
      // final segment BEFORE we tear the document down (otherwise the last
      // up-to-30s of narration is lost to the destroy-before-flush race).
      await this.sendToOffscreen({ kind: 'audio/stop' });
      this.micOn = false;
      this.micStreaming = false;
      if (!this.videoOn) await this.closeOffscreen().catch(() => {});
    }
    this.broadcastState();
  }

  /**
   * Toggle tab video capture, mirroring `setMic`. Turning on resolves the
   * active session tab, mints a tabCapture stream id in the SW, and hands it to
   * the shared offscreen document. Turning off awaits the stop handshake so the
   * final segment is delivered before the document may be torn down. Throws a
   * readable error on failure (surfaced by the `video/toggle` response) — a tab
   * that cannot be captured must not break the session.
   */
  private async setVideo(on: boolean): Promise<void> {
    if (on) {
      const session = this.current;
      if (!session) throw new Error('No active session to record video for.');
      const tabId = await this.activeSessionTabId();
      if (tabId < 0) throw new Error('No session tab to capture.');
      const streamId = await this.getTabStreamId(tabId);
      await this.ensureOffscreen();
      const res = await this.sendToOffscreen({
        kind: 'video/start',
        sessionId: session.id,
        startedAt: this.sessionStartEpoch,
        streamId,
        // Tab audio is captured by default; acquireStream falls back to
        // video-only when the tab has no capturable audio.
        audio: true,
      });
      if (res && res.ok) {
        this.videoOn = true;
        this.lastError = undefined;
      } else {
        this.videoOn = false;
        if (!this.micOn) await this.closeOffscreen().catch(() => {});
        throw new Error(
          (res && res.error) || 'Could not start tab video capture.',
        );
      }
    } else {
      // Await the stop handshake: the offscreen must deliver the final video
      // segment before the document may be destroyed.
      await this.sendToOffscreen({ kind: 'video/stop' });
      this.videoOn = false;
      if (!this.micOn) await this.closeOffscreen().catch(() => {});
    }
    this.broadcastState();
  }

  /**
   * Promise wrapper over `chrome.tabCapture.getMediaStreamId`. Stream ids are
   * single-use and expire in seconds, so callers mint one right before use.
   * Fails with a readable error when tab capture is unavailable (unsupported
   * browser/page, or the extension was never invoked on the tab — the E2E
   * degraded path).
   */
  private getTabStreamId(tabId: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const tabCapture = chrome.tabCapture;
      if (!capabilities.tabCapture()) {
        reject(new Error('Tab capture is not available in this browser.'));
        return;
      }
      try {
        tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
          const err = chrome.runtime.lastError;
          if (err || !streamId) {
            reject(
              new Error(err?.message || 'Could not get a tab capture stream.'),
            );
          } else {
            resolve(streamId);
          }
        });
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private sendToOffscreen(
    msg: Extract<
      RequestMessage,
      {
        kind:
          | 'audio/start'
          | 'audio/pause'
          | 'audio/resume'
          | 'audio/keyterms'
          | 'audio/dictation'
          | 'audio/stop'
          | 'video/start'
          | 'video/pause'
          | 'video/resume'
          | 'video/stop';
      }
    >,
  ): Promise<
    { ok: boolean; error?: string; streaming?: boolean } | undefined
  > {
    // Reaches the offscreen document's onMessage listener; the OFFSCREEN_MARKER
    // tells the background's own request handler to ignore it, so only the
    // offscreen document responds. Returns that response so callers can await
    // the start result / stop-flush completion.
    return chrome.runtime
      .sendMessage({ ...msg, [OFFSCREEN_MARKER]: true })
      .catch(() => undefined);
  }

  private async isMicGranted(): Promise<boolean> {
    try {
      const got = await chrome.storage.local.get(STORAGE_KEYS.micGranted);
      return got[STORAGE_KEYS.micGranted] === true;
    } catch {
      return false;
    }
  }

  /** Open the visible permission page and wait until the grant is recorded. */
  private async requestMicPermission(): Promise<void> {
    const url = chrome.runtime.getURL(MIC_PERMISSION_PATH);
    const tab = await chrome.tabs.create({ url });
    const openedTabId = tab.id;

    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        chrome.storage.onChanged.removeListener(onChanged);
        chrome.tabs.onRemoved.removeListener(onRemoved);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Timed out waiting for microphone permission.'));
      }, 120_000);
      const onChanged = (
        changes: { [key: string]: chrome.storage.StorageChange },
        area: string,
      ): void => {
        if (area === 'local' && changes[STORAGE_KEYS.micGranted]?.newValue === true) {
          cleanup();
          resolve();
        }
      };
      const onRemoved = (closedTabId: number): void => {
        if (closedTabId !== openedTabId) return;
        void this.isMicGranted().then((granted) => {
          cleanup();
          if (granted) resolve();
          else reject(new Error('Microphone permission was not granted.'));
        });
      };
      chrome.storage.onChanged.addListener(onChanged);
      chrome.tabs.onRemoved.addListener(onRemoved);
    });
  }

  /** In-flight creation, so concurrent callers (mic + video starting together)
   *  don't both call createDocument — the second would throw. */
  private offscreenCreating: Promise<void> | null = null;

  /**
   * `need` matters only without offscreen documents (Safari), where the page
   * is hosted in hidden frames: the recorder window's host records the
   * microphone, and the share page also hosts a decode-only one, so audio can
   * be decoded for transcription after the recorder window is closed.
   */
  private async ensureOffscreen(need: 'mic' | 'decode' = 'mic'): Promise<void> {
    if (this.offscreenCreating) return this.offscreenCreating;
    if (!capabilities.offscreen()) {
      if (await this.hasOffscreen(need)) return;
      if (need === 'decode') {
        // Stop opens the share page; give its host a moment to load, once.
        // After a wait that found none, later segments fail at once for a
        // minute instead of each waiting again.
        if (Date.now() >= this.noDecodeHostUntil) {
          for (let i = 0; i < 10; i++) {
            await new Promise((r) => setTimeout(r, 500));
            if (await this.hasOffscreen(need)) return;
          }
          this.noDecodeHostUntil = Date.now() + 60_000;
        }
        throw new DecodeHostMissingError();
      }
      throw new Error('Keep the Session Recorder window open to record with the microphone.');
    }
    if (await this.hasOffscreen()) return;
    this.offscreenCreating = chrome.offscreen
      .createDocument({
        url: chrome.runtime.getURL(OFFSCREEN_PATH),
        reasons: [chrome.offscreen.Reason.USER_MEDIA],
        justification:
          'Record microphone narration and tab video during a session.',
      })
      .finally(() => {
        this.offscreenCreating = null;
      });
    return this.offscreenCreating;
  }

  private async closeOffscreen(): Promise<void> {
    if (capabilities.offscreen() && (await this.hasOffscreen())) {
      await chrome.offscreen.closeDocument();
    }
  }

  /**
   * Pause and stop check for a recorder that may still run after a restart.
   * In Safari it lives in the recorder window, so with that window closed
   * there is nothing to ask (and no ping timeout to wait out).
   */
  private async mayHaveAudioHost(): Promise<boolean> {
    if (!capabilities.offscreen() && !(await recorderWindowOpen())) return false;
    return this.hasOffscreen();
  }

  private async hasOffscreen(need: 'mic' | 'decode' = 'mic'): Promise<boolean> {
    if (!capabilities.offscreen()) {
      const reply = await Promise.race([
        chrome.runtime.sendMessage({ kind: 'offscreen/ping', need, [OFFSCREEN_MARKER]: true }).catch(() => undefined),
        new Promise<undefined>((r) => setTimeout(() => r(undefined), 1000)),
      ]);
      const r = reply as { ok?: boolean; hostId?: string } | undefined;
      if (need === 'decode' && !r?.ok) setDecodeHost(undefined);
      if (need === 'decode' && r?.ok) {
        // Decode requests go to this host only, not every open share page.
        setDecodeHost(r.hostId);
        this.noDecodeHostUntil = 0;
      }
      return r?.ok === true;
    }
    try {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      });
      return contexts.length > 0;
    } catch {
      return false;
    }
  }

  // --------------------------------------------------------------------------
  // Transcription queue (sequential)
  // --------------------------------------------------------------------------

  /**
   * Queue a segment for transcription. Dictation runs ahead of narration because
   * a composer waits on it, and in arrival order so its words stay in sequence.
   */
  private enqueueTranscription(event: SessionEvent, sessionId: string): void {
    const key = `${sessionId}/${event.id}`;
    if (this.transcribing.has(key)) return;
    this.transcribing.add(key);
    this.transTotal += 1;
    const narration = isDictatedSpeech(event) ? this.transQueue.findIndex((job) => !isDictatedSpeech(job.event)) : -1;
    this.transQueue.splice(narration < 0 ? this.transQueue.length : narration, 0, { sessionId, event });
    void this.drainTranscription();
  }

  private async drainTranscription(): Promise<void> {
    if (this.transRunning) return;
    this.transRunning = true;
    try {
      for (;;) {
        const job = this.transQueue.shift();
        if (!job) break;
        try {
          await this.runTranscription(job.sessionId, job.event);
        } finally {
          this.transcribing.delete(`${job.sessionId}/${job.event.id}`);
        }
        this.transDone += 1;
        broadcast({
          kind: 'transcription/progress',
          sessionId: job.sessionId,
          done: this.transDone,
          total: this.transTotal,
        });
      }
    } finally {
      this.transRunning = false;
      // Reset counters once the queue is fully drained.
      this.transDone = 0;
      this.transTotal = 0;
    }
  }

  private async runTranscription(
    sessionId: string,
    event: SessionEvent,
  ): Promise<void> {
    let payload = event.payload as VoiceSegmentPayload;
    // Make sure the base event is durable before we overwrite it (put by id).
    await this.writer?.flush().catch(() => {});
    let failure: string | undefined;

    try {
      const config = await this.loadTranscriptionConfig();
      if (!config) return; // no provider configured — leave transcript null

      if (!payload.assetId) return; // streamed segment: no audio to batch-transcribe
      const asset = await getAsset(payload.assetId);
      if (!asset) return;

      if (config.managed) {
        // Proofline just failed to answer: wait for the retry instead of
        // decoding audio for a request that can't be sent.
        if (prooflineRecentlyUnavailable()) throw prooflineUnavailableError();
        await this.ensureOffscreen('decode');
        const connection = requireConnection(await loadProoflineSettings());
        const request: NonNullable<VoiceSegmentPayload['transcriptionRequest']> = payload.transcriptionRequest ?? {
          id: await transcriptionRequestId(sessionId, event.id, payload.transcriptionGeneration),
          organizationId: connection.organizationId,
          provider: config.provider === 'elevenlabs' ? 'elevenlabs' : 'deepgram',
          language: config.language,
          keyterms: sessionId === this.current?.id ? [...this.pageKeyterms] : [],
        };
        payload = { ...payload, transcriptionRequest: request };
        await appendEvents([{ ...event, payload } as SessionEvent]);
        Object.assign(config, {
          requestId: request.id,
          organizationId: request.organizationId,
          provider: request.provider,
          language: request.language,
          keyterms: request.keyterms,
        });
      }
      const result = await transcribe(asset.blob, {
        ...config,
        keyterms: config.managed
          ? config.keyterms
          : sessionId === this.current?.id ? this.pageKeyterms : [],
      });
      this.routeDictation(sessionId, result.text, true, payload.tStart);
      const updated = {
        ...event,
        payload: {
          ...payload,
          transcript: result.text,
          words: result.words,
          provider: config.managed ? `proofline/${config.provider}` : config.provider,
          transcriptionError: undefined,
          transcriptionTerminalFailure: undefined,
          transcriptionWaiting: undefined,
        },
      } as SessionEvent;
      await appendEvents([updated]);
      this.updateRecent(updated);
    } catch (e) {
      // Safari: a segment waiting for Proofline keeps waiting while no page can
      // decode its audio, instead of turning into an error nothing retries.
      const failed =
        e instanceof DecodeHostMissingError && payload.transcriptionWaiting
          ? payload
          : transcriptionFailure(payload, e);
      failure = failed.transcriptionError;
      const updated = { ...event, payload: failed } as SessionEvent;
      await appendEvents([updated]).catch(() => {});
      this.updateRecent(updated);
      // After the write, so the retry's check for waiting segments sees it.
      if (failed.transcriptionWaiting) void this.deferUntilProoflineAnswers(sessionId);
    } finally {
      const targetId = this.dictationJobs.get(event.id);
      if (targetId) {
        this.dictationJobs.delete(event.id);
        this.sendDictationStatus(targetId, failure);
      }
    }
  }

  /** Remember a session whose transcription waits for Proofline, and retry it every minute. */
  private async deferUntilProoflineAnswers(sessionId: string): Promise<void> {
    try {
      await this.prooflineDeferred.add(sessionId);
      if (!(await chrome.alarms.get(PROOFLINE_RETRY_ALARM))) {
        chrome.alarms.create(PROOFLINE_RETRY_ALARM, { periodInMinutes: 1 });
      }
    } catch {
      /* the user can still retry each segment */
    }
  }

  private async retryDeferredTranscription(): Promise<void> {
    if (prooflineRecentlyUnavailable()) return;
    const ids = await this.prooflineDeferred.read().catch(() => [] as string[]);
    if (!ids.length) {
      await chrome.alarms.clear(PROOFLINE_RETRY_ALARM).catch(() => false);
      return;
    }
    // Safari: nothing can decode the audio until the recorder window or a
    // report page is open; keep the list and try again on the next alarm.
    if (!capabilities.offscreen() && !(await this.hasOffscreen('decode'))) return;
    // A session leaves the list once none of its segments waits any more;
    // segments that fail again put it back.
    for (const id of ids) {
      await this.prooflineDeferred
        .settle(id, async () => (await this.transcribePending(id)) > 0)
        .catch(() => {});
    }
  }

  /** Queue a session's untranscribed segments; returns how many still wait for Proofline. */
  private async transcribePending(sessionId: string): Promise<number> {
    let waiting = 0;
    try {
      const events = await getEvents(sessionId);
      for (const e of events) {
        if (e.type !== 'voice-segment') continue;
        const p = e.payload as VoiceSegmentPayload;
        if ((!p.transcriptionError || p.transcriptionWaiting) && (p.transcript === null || p.transcript === undefined)) {
          if (p.transcriptionWaiting) waiting++;
          this.enqueueTranscription(e, sessionId);
        }
      }
    } catch {
      // Unknown: count it as waiting so the session stays on the retry list.
      return 1;
    }
    return waiting;
  }

  private async loadTranscriptionConfig(): Promise<TranscriptionConfig | null> {
    try {
      const got = await chrome.storage.local.get(STORAGE_KEYS.transcription);
      const cfg = got[STORAGE_KEYS.transcription] as
        | Partial<TranscriptionConfig>
        | undefined;
      const proofline = await loadProoflineSettings();
      if (proofline.aiMode === 'proofline') {
        return { provider: 'deepgram', apiKey: '', managed: true };
      }
      if (!cfg || !cfg.provider || !cfg.apiKey) return null;
      return cfg as TranscriptionConfig;
    } catch {
      return null;
    }
  }

  // --------------------------------------------------------------------------
  // Asset storage helpers
  // --------------------------------------------------------------------------

  private readonly storeScreenshot = async (
    jpegBase64: string,
    sessionId: string | undefined,
  ): Promise<{ assetId: string; size: number }> => {
    // The shot belongs to the session that asked for it; if that session has
    // ended (or another started) while it was taken and processed, drop it.
    if (!sessionId || this.current?.id !== sessionId) throw new Error('Session changed before the screenshot was saved');
    const bytes = base64ToBytes(jpegBase64);
    const blob = new Blob([bytes], { type: 'image/jpeg' });
    const asset = await this.putAssetBlob('screenshot', blob, 'image/jpeg');
    return { assetId: asset.id, size: asset.size };
  };

  private readonly storeBodyAsset = async (
    text: string,
    mime: string,
    base64: boolean,
  ): Promise<string> => {
    const type = mime || 'application/octet-stream';
    const blob = base64
      ? new Blob([base64ToBytes(text)], { type })
      : new Blob([text], { type });
    const asset = await this.putAssetBlob('net-body', blob, type);
    return asset.id;
  };

  private async putAssetBlob(
    kind: AssetKind,
    blob: Blob,
    mime?: string,
  ): Promise<Asset> {
    const asset: Asset = {
      id: newId('ast'),
      sessionId: this.current?.id ?? '',
      kind,
      mime: mime || blob.type || 'application/octet-stream',
      size: blob.size,
      blob,
    };
    await putAsset(asset);
    if (this.current) this.current.assetBytes += asset.size;
    return asset;
  }

  // --------------------------------------------------------------------------
  // Page hook (browsers without chrome.debugger)
  // --------------------------------------------------------------------------

  private async onRecorderWindowMaybeClosed(windowId: number): Promise<void> {
    if (!(await recorderWindowClosed(windowId))) return;
    if (!this.micOn) return;
    this.micOn = false;
    const streamed = this.micStreaming;
    this.recordEvent({
      type: 'session-note',
      payload: {
        kind: 'warning',
        text: streamed
          ? 'Microphone stopped: the Session Recorder window was closed. Live transcripts are kept; audio recorded since the last transcribed speech is lost.'
          : 'Microphone stopped: the Session Recorder window was closed. Narration after its last save (up to 5 seconds) is lost.',
      },
    });
    this.micStreaming = false;
    this.broadcastState();
  }

  /**
   * Turn the page hook's reporting on or off in every session tab (pause and
   * resume). Content capture itself stays as it is: in Chrome, and for file
   * capture, pausing works by dropping events in recordEvent.
   */
  private setPageCapture(on: boolean): void {
    if (!(this.dbg instanceof PageCaptureSource)) return;
    for (const t of this.current?.tabs ?? []) {
      void sendToTab(t.tabId, { kind: 'content/pageCapture', on }).catch(() => {});
    }
  }

  /** Inject the main-world hook into every frame of an already-open tab. */
  private async injectPageHook(tabId: number): Promise<void> {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: [PAGE_HOOK_FILE],
      world: 'MAIN',
    });
  }

  /** Register (or remove) the hook for pages that load while recording. */
  private async setPageHookRegistered(on: boolean): Promise<void> {
    const existing = await chrome.scripting
      .getRegisteredContentScripts({ ids: [PAGE_HOOK_SCRIPT_ID] })
      .catch(() => [] as chrome.scripting.RegisteredContentScript[]);
    if (on && !existing.length) {
      await chrome.scripting.registerContentScripts([
        {
          id: PAGE_HOOK_SCRIPT_ID,
          matches: ['<all_urls>'],
          js: [PAGE_HOOK_FILE],
          runAt: 'document_start',
          allFrames: true,
          world: 'MAIN',
          persistAcrossSessions: false,
        },
      ]);
    } else if (!on && existing.length) {
      await chrome.scripting.unregisterContentScripts({ ids: [PAGE_HOOK_SCRIPT_ID] });
    }
  }

  /** The visible area of a tab, only while it is the active tab of its window. */
  private async captureVisible(tabId: number, quality: number): Promise<string> {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active) throw new Error('The tab is not visible.');
    const image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality });
    // captureVisibleTab shows whatever tab is in front when it runs: keep the
    // image only if the session tab is still the one there.
    const after = await chrome.tabs.get(tabId);
    if (!after.active || after.windowId !== tab.windowId) throw new Error('The tab was switched during the screenshot.');
    return image;
  }

  /** SPA routes and window.open from the page hook (no webNavigation events). */
  private onPageNavigation(
    tabId: number,
    rec: Extract<PageRecord, { k: 'route' | 'open' }>,
  ): void {
    if (!this.isSessionTab(tabId)) return;
    if (rec.k === 'open') {
      this.multitab.expectOpenedTab(tabId, rec.url);
      return;
    }
    // Routes come from the page itself; apply the session's URL redaction
    // (login callbacks and reset links carry tokens in the query).
    const url = this.cleanUrl(rec.url);
    const info = this.current?.tabs.find((t) => t.tabId === tabId);
    if (info) info.url = url;
    this.recordEvent({
      type: 'spa-route',
      tabId,
      payload: { url, method: rec.method === 'popstate' ? 'popstate' : rec.method === 'pushState' ? 'pushState' : 'replaceState' },
    });
  }

  /**
   * Inject the content scripts into a tab that is being recorded.
   *
   * Manifest-declared content scripts only run when a page loads, so a tab that
   * was already open when recording starts has none. Without this, interaction
   * capture, file capture, and annotation silently do nothing on that tab (the
   * debugger-based network and console capture still works, which is why the bug
   * looks like "annotate does nothing" rather than "recording is dead"). We
   * inject into all frames; each script guards against double-injection, so a
   * later manifest load on navigation does not double-bind. Restricted pages
   * (chrome://, the web store) reject injection, which we ignore.
   */
  private async ensureContentScripts(tabId: number): Promise<void> {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: [
          'content-scripts/interactions.js',
          'content-scripts/annotations.js',
          'content-scripts/point-annotations.js',
          'content-scripts/file-capture.js',
        ],
      });
    } catch {
      /* restricted page or no host access — capture degrades, not fatal */
    }
  }

  // --------------------------------------------------------------------------
  // Rehydration after a service-worker restart
  // --------------------------------------------------------------------------

  /** Safari: earlier builds' recordings moved into extension storage (once). */
  private readonly storageReady: Promise<unknown> = migrateLegacyStorage().catch(() => 0);

  private async rehydrate(): Promise<void> {
    await this.storageReady;
    if (this.current || this.rehydrating) return;
    // Synchronous flag: init() and onStartup/onInstalled can all fire rehydrate
    // on cold start; without this guard they race past the `await listSessions()`
    // and double-attach / emit duplicate rehydrate notes.
    this.rehydrating = true;
    try {
      const sessions = await listSessions();
      const live = sessions.find(
        (s) => s.status === 'recording' || s.status === 'paused',
      );
      if (!live) {
        // A restart can leave the page hook registered with nothing recording.
        if (this.dbg instanceof PageCaptureSource) await this.dbg.clearIfIdle();
        return;
      }

      this.current = live;
      this.sessionStartEpoch = live.startedAt;
      this.paused = live.status === 'paused';
      this.micOn = false;
      // The offscreen doc survives SW restarts and may still be recording; its
      // next video/segment still lands correctly, but the UI shows video off
      // (mirrors micOn — the user re-toggles to resume control).
      this.videoOn = false;
      this.annotating = false;
    this.pointing = false;
      this.recent = [];
      this.lastError = undefined;
      this.lastAnnotationShot = undefined;
      this.writer = new EventWriter();
      this.network.reset();
      this.console.reset();
      this.screenshots.reset();

      const primary =
        live.tabs.find((t) => t.role === 'primary') ?? live.tabs[0];
      this.lastActiveSessionTab = primary?.tabId;

      // Best-effort re-attach to any surviving tab.
      for (const t of live.tabs) {
        try {
          await chrome.tabs.get(t.tabId);
          await this.dbg.attach(t.tabId);
          t.attached = true;
          t.attachedAt = Date.now();
          delete t.detachedAt;
          await this.ensureContentScripts(t.tabId);
          await sendToTab(t.tabId, { kind: 'content/setActive', active: true, hoverDwellMs: live.settings.hoverDwellMs, pageCapture: !this.paused });
        } catch {
          t.attached = false;
        }
      }

      this.multitab.start();
      this.registerNavListeners();
      this.startHeartbeat();

      this.recordEvent({
        type: 'session-note',
        payload: {
          kind: 'rehydrate',
          text: 'Recorder restarted; a brief capture gap may have occurred.',
        },
      });
      await this.persistSession();
      this.broadcastState();
    } catch {
      /* nothing to recover */
    } finally {
      this.rehydrating = false;
    }
  }

  // --------------------------------------------------------------------------
  // Small utilities
  // --------------------------------------------------------------------------

  private isSessionTab(tabId: number): boolean {
    if (!this.current) return false;
    return this.current.tabs.some((t) => t.tabId === tabId);
  }

  /**
   * A page address as it may be stored: with the session's URL redaction
   * (query and fragment credentials such as reset tokens) when it is on.
   */
  private cleanUrl(url: string, settings: CaptureSettings = this.activeSettings()): string {
    return settings.redactionEnabled ? redactUrl(url, settings.customRedaction) : url;
  }

  private activeSettings(): CaptureSettings {
    return this.current?.settings ?? makeDefaultSettings();
  }

  /** Resolve the session tab a manual action should target. */
  private async activeSessionTabId(): Promise<number> {
    const session = this.current;
    if (!session) return -1;

    try {
      const [active] = await chrome.tabs.query({
        active: true,
        lastFocusedWindow: true,
      });
      if (active?.id !== undefined && this.isSessionTab(active.id)) {
        return active.id;
      }
    } catch {
      /* fall through */
    }

    if (
      this.lastActiveSessionTab !== undefined &&
      this.isSessionTab(this.lastActiveSessionTab)
    ) {
      return this.lastActiveSessionTab;
    }

    const primary =
      session.tabs.find((t) => t.role === 'primary') ?? session.tabs[0];
    return primary ? primary.tabId : -1;
  }

  private async loadDefaultSettings(): Promise<Partial<CaptureSettings>> {
    try {
      const got = await chrome.storage.local.get(STORAGE_KEYS.defaultSettings);
      const stored = got[STORAGE_KEYS.defaultSettings] as
        | Partial<CaptureSettings>
        | undefined;
      return stored ?? {};
    } catch {
      return {};
    }
  }

  private startHeartbeat(): void {
    chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 0.4 });
  }

  private stopHeartbeat(): void {
    void chrome.alarms.clear(HEARTBEAT_ALARM);
  }

  private async persistSession(): Promise<void> {
    if (!this.current) return;
    try {
      await updateSession(this.current);
    } catch {
      /* transient — the next heartbeat retries */
    }
  }

  private buildState(): AppState {
    // Fall back to the just-stopped session so the panel can show its review.
    const session = this.current ?? this.lastStopped;
    return {
      session,
      recentEvents: [...this.recent],
      recording:
        !!session &&
        (session.status === 'recording' || session.status === 'paused'),
      paused: this.paused,
      micOn: this.micOn,
      videoOn: this.videoOn,
      annotating: this.annotating,
      pointing: this.pointing,
      attachedTabIds: this.dbg.attachedTabs(),
      error: this.lastError,
    };
  }

  private broadcastState(): void {
    broadcast({ kind: 'state/update', state: this.buildState() });
    for (const tab of this.current?.tabs ?? []) void sendToTab(tab.tabId, { kind: 'content/mic', on: this.micOn && !this.paused });
  }
}

// ----------------------------------------------------------------------------
// Entry point
// ----------------------------------------------------------------------------

export default defineBackground(() => {
  void restrictStorageToTrustedContexts().catch(() => {});
  const orchestrator = new Orchestrator();
  orchestrator.init();
  // Test hook for the E2E suite (service-worker global only; not web-exposed).
  (globalThis as Record<string, unknown>).__srTest = (
    msg: RequestMessage,
    senderTabId?: number,
  ) => orchestrator.dispatchForTest(msg, senderTabId);
});
