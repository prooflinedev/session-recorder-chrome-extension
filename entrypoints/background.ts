import { askRegions, forgetTab, isVisibleTab, protectedFrame, regionsFor, expectedDocumentKey } from '@/lib/privacy/frame';
import type { Regions } from '@/lib/replay/feed-timeline';
import { captureSize, isCapturePreference, SCREENSHOT_FPS, type CaptureMode, type CapturePreference } from '@/lib/replay/quality';
import { TabHandoff } from '@/lib/replay/tab-handoff';
import { ReplayTabHistory } from '@/lib/replay/tab-history';
import { ReplayCapture } from '@/lib/replay/capture';
import { REPLAY_WINDOW_MS } from '@/lib/replay/buffer';
import { EMAIL_IN_TEXT } from '@/lib/capture/private-keys';
import { REDACTED, redactUrl } from '@/lib/capture/redaction';
import { TypedValues } from '@/lib/capture/typed';
import {
  prepareTranscriptionRetry,
  transcriptionFailure,
  transcriptionRequestId,
} from '@/lib/transcription/retry';
import { loadProoflineSettings, requireConnection } from '@/lib/proofline/settings';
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
  inTime,
  sendToTab,
  type AppState,
  type RecorderState,
  type RequestMessage,
  type ResponseFor,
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
  saveReplaySession,
  deleteSession,
  EventWriter,
  getAsset,
  getAssetsMeta,
  getEvents,
  getSession,
  listSessions,
  putAsset,
  storageEstimate,
  updateSession,
} from '@/lib/storage';
import { DebuggerManager } from '@/lib/capture/debugger';
import { FEED_CHANNEL, LiveFeed } from '@/lib/capture/live-feed';
import { NetworkCapturer } from '@/lib/capture/network';
import { ConsoleCapturer } from '@/lib/capture/console';
import { ScreenshotScheduler } from '@/lib/capture/screenshots';
import { MultiTabTracker } from '@/lib/capture/multitab';
import { newId } from '@/lib/util/ids';
import { transcribe } from '@/lib/transcription';
import type { TranscriptionConfig } from '@/lib/transcription/provider';
import { estimateForLevels } from '@/lib/export/bundle';
import { nameRecordedSession } from '@/lib/sharing/session-title';

// ----------------------------------------------------------------------------
// Constants
// ----------------------------------------------------------------------------

const HEARTBEAT_ALARM = 'sr-heartbeat';
const OFFSCREEN_PATH = 'offscreen.html';
const MIC_PERMISSION_PATH = 'mic-permission.html';
/** A page can hang this long before its live pictures are given up. Meanwhile they wait. */
const HANGING_PAGE_MS = 3000;
/**
 * On a Mac, a page moves further and springs back when it, or a box on it, is
 * pulled past its end. Chrome does not say how far, so masks would slip.
 * Recorded pages do not do this up and down. Sideways it also leads back to the
 * page before, so there the masks follow the wheel (see `Pulls`), except over
 * an embedded page: nobody hears its wheel.
 */
const NO_BOUNCE = {
  css: 'html{overscroll-behavior-y:none!important}' +
    'html:has(:is(iframe,frame,object,embed,fencedframe):hover){overscroll-behavior-x:none!important}',
  origin: 'USER',
} as const;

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
  // The network capturer leaves out what happens during the pause by itself.
  // What it still reports then is from before.
  'net-request',
]);

/** Console methods routed to the console capturer (everything else is Network.*). */
const CONSOLE_METHODS = new Set<string>([
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Log.entryAdded',
]);

/** Said when no tab is attached any more, for example after Cancel on Chrome's debugging bar. */
const NOTHING_ATTACHED =
  'Network requests and console messages will not be recorded until you start a new recording.';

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
function sessionNameFor(tab: Pick<chrome.tabs.Tab, 'title' | 'url'>, now: number): string {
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

/** What was typed into private fields during this recording or replay. Everything recorded is searched for it. */
const typed = new TypedValues();
/** Chrome keeps this in memory only. It is needed when Chrome restarts the worker. */
const TYPED_KEY = 'typedPrivateText';

function forgetTyped(): void {
  typed.clear();
  void chrome.storage.session.remove(TYPED_KEY);
}

/** An address as it is stored. */
function sessionUrl(url: string, settings: CaptureSettings): string {
  return settings.redactionEnabled ? typed.clean(redactUrl(url, settings.customRedaction), Date.now()) : url;
}

/** A title as it is stored: a page without one has its address there, and a mailbox says whose it is. */
function sessionTitle(title: string, settings: CaptureSettings): string {
  return settings.redactionEnabled ? sessionUrl(title, settings).replace(EMAIL_IN_TEXT, REDACTED) : title;
}

type ArrivingTab = { capture: ReplayCapture; consoleToo: boolean };

class Orchestrator {
  private replay: ReplayCapture | null = null;
  /** The offscreen document is encoding replay video. */
  private replayVideoOn = false;
  private replayPreference: CapturePreference = 'auto';
  /** When the last masked screenshot for replay was taken. */
  private replayShotAt = 0;
  private handoff?: TabHandoff;
  /** The tab replay is switching to, with what it reported before the switch is done. */
  private arriving?: ArrivingTab;
  private readonly replayTabs = new ReplayTabHistory();
  private replayStartedAt = 0;
  private replayBusy = false;
  private replayStopping?: Promise<{ ok: true }>;
  private replayError: string | undefined;
  private replayReady: Promise<void> = Promise.resolve();

  private async recoverReplay(): Promise<void> {
    const preference = await chrome.storage.local.get('replayCaptureMode').then((s) => s.replayCaptureMode).catch(() => undefined);
    if (isCapturePreference(preference)) this.replayPreference = preference;
    const stored = await chrome.storage.session.get('instantReplayTab');
    if (typeof stored.instantReplayTab === 'number') {
      // The offscreen document can outlive a service worker and keep encoding.
      await this.releaseReplayVideo();
      await this.release(stored.instantReplayTab);
      await sendToTab(stored.instantReplayTab, { kind: 'content/setActive', active: false });
      await chrome.storage.session.remove('instantReplayTab');
      this.replayError = 'Instant Replay was interrupted. Unsaved activity was cleared. Turn it on again to capture.';
    }
  }

  /** Whether the recorder page asks about a tab that is being recorded. */
  private isRecording(tabId: number, sender: chrome.runtime.MessageSender): boolean {
    if (sender.url !== chrome.runtime.getURL('offscreen.html')) return false;
    return this.current ? this.isSessionTab(tabId) : this.replay?.tabId === tabId;
  }

  /** What the page and Chrome say about a recorded tab now, to mask its live pictures. */
  private async regionsNow({ tabId, hidden, since, quick }: Extract<RequestMessage, { kind: 'privacy/regions' }>): Promise<Regions> {
    const [answer, browserZoom, covered] = await Promise.all([
      askRegions(tabId, HANGING_PAGE_MS, { since, quick }),
      chrome.tabs.getZoom(tabId).catch(() => undefined),
      // Still the open tab of its window: only another window hides it.
      hidden ? isVisibleTab(tabId) : undefined,
    ]);
    return {
      report: answer?.report && { ...answer.report, browserZoom },
      notes: answer?.notes?.map((report) => ({ ...report, browserZoom })),
      refused: answer?.refused,
      took: answer?.took,
      expectedDocumentKey: await expectedDocumentKey(tabId),
      covered,
      live: this.feed.isOpen(tabId),
    };
  }

  /** Starts live pictures of a tab. */
  private async openFeed(tabId: number): Promise<{ ok: boolean }> {
    try {
      await inTime(chrome.scripting.insertCSS({ target: { tabId }, ...NO_BOUNCE }));
      await inTime(this.feed.open(tabId));
      return { ok: true };
    } catch {
      // Restore scrolling without making the recorder wait on a frozen tab.
      void this.closeFeed(tabId);
      return { ok: false };
    }
  }

  /** Ends live pictures of a tab, also after Chrome ended them, and leaves the page as it was. */
  private async closeFeed(tabId: number): Promise<void> {
    const style = { target: { tabId }, ...NO_BOUNCE };
    await inTime(Promise.all([this.feed.close(tabId), chrome.scripting.removeCSS(style)])).catch(() => {});
    // They were started again meanwhile.
    if (this.feed.isOpen(tabId)) await inTime(chrome.scripting.insertCSS(style)).catch(() => {});
  }

  /** Detaches the debugger, which also ends the tab's live pictures. */
  private async release(tabId: number): Promise<void> {
    await this.closeFeed(tabId);
    await this.dbg.detach(tabId);
  }

  /**
   * Size of the tab video: the page's own screen pixels (viewport times its
   * pixel ratio), fitted inside 1080p. The page reports its viewport; Chrome's
   * tab size can differ from it, which gave the picture the wrong shape.
   */
  private async tabCaptureSize(tabId: number): Promise<{ width: number; height: number } | undefined> {
    // Chrome's "started debugging this browser" bar slides in just after the
    // debugger attaches and makes the page shorter. Measure once the page has
    // kept one size for a moment, or the whole take is letterboxed.
    const read = async () => {
      const report = await regionsFor(tabId).catch(() => undefined);
      if (report) return captureSize(report.viewport, report.pixelRatio);
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      return captureSize({ width: tab?.width ?? 0, height: tab?.height ?? 0 });
    };
    const QUIET_MS = 250, MAX_MS = 1500, STEP_MS = 50;
    const started = Date.now();
    let size = await read();
    let stableSince = Date.now();
    while (Date.now() - stableSince < QUIET_MS && Date.now() - started < MAX_MS) {
      await new Promise((resolve) => setTimeout(resolve, STEP_MS));
      const next = await read();
      if (next?.width !== size?.width || next?.height !== size?.height) {
        size = next;
        stableSince = Date.now();
      }
    }
    return size;
  }

  /**
   * One masked screenshot of the recorded tab (base64 JPEG) for the replay
   * encoder, used when Chrome refuses live pictures. Never an unmasked picture.
   */
  private async replayPicture(replay: ReplayCapture): Promise<{ data?: string; reason?: string }> {
    const { tabId } = replay;
    const wait = this.replayShotAt + 1000 / SCREENSHOT_FPS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.replayShotAt = Date.now();
    if (!(await isVisibleTab(tabId))) return { reason: 'Recorded tab not visible' };
    if (this.replay !== replay || tabId !== replay.tabId || this.replayPreference === 'stream') return { reason: 'Capture changed' };
    const { data, reason } = await protectedFrame(tabId, 85, { retries: 0, shot: this.debuggerShot });
    return reason ? { reason } : { data };
  }

  /**
   * The tab's viewport from its attached debugger. Chrome limits its normal
   * screenshots to 2 per second; this one has no such limit. Masked by the caller.
   */
  private readonly debuggerShot = async (tabId: number): Promise<string | undefined> => {
    if (!this.dbg.isAttached(tabId)) return undefined;
    const { data } = await this.dbg.send<{ data: string }>(tabId, 'Page.captureScreenshot', {
      format: 'jpeg',
      quality: 90,
      optimizeForSpeed: true,
    });
    return data;
  };

  private offscreenRequest<
    K extends 'replayvideo/start' | 'replayvideo/preference' | 'replayvideo/tab' | 'replayvideo/save' | 'replayvideo/stop' | 'recorder/state',
  >(
    msg: Extract<RequestMessage, { kind: K }>,
  ): Promise<ResponseFor[K] | undefined> {
    return chrome.runtime.sendMessage({ ...msg, [OFFSCREEN_MARKER]: true }).catch(() => undefined);
  }

  private followTab(tabId: number): void {
    // Unfollowed or not-yet-loaded tabs leave replay on the current tab; frames
    // stay black while that tab is hidden.
    void this.handoff?.tabActivated(tabId).catch(() => {});
  }

  /** Follows a tab only when its window is the one the user is in. */
  private async followIfInFront(tab: chrome.tabs.Tab): Promise<void> {
    const front = await chrome.windows.getLastFocused().catch(() => undefined);
    if (tab.id !== undefined && (!front || front.id === tab.windowId)) this.followTab(tab.id);
  }

  private async attachForReplay(tabId: number): Promise<void> {
    await this.dbg.attach(tabId);
    // Replay never retrieves bodies. Keep Chrome's own network buffers small too.
    await this.dbg.send(tabId, 'Network.enable', { maxTotalBufferSize: 1_048_576, maxResourceBufferSize: 65_536 });
  }

  private async addReplayScripts(tabId: number): Promise<void> {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content-scripts/privacy.js', 'content-scripts/interactions.js'],
      // Otherwise Chrome waits for the page to finish loading.
      injectImmediately: true,
    });
  }

  private replayMode(): CaptureMode | undefined {
    if (!this.replayVideoOn || !this.replay) return undefined;
    if (this.replayPreference === 'screenshot') return 'screenshot';
    if (this.feed.isReady(this.replay.tabId)) return 'stream';
    return this.replayPreference === 'stream' ? 'waiting' : 'screenshot';
  }

  private async setReplayPreference(capturePreference: CapturePreference) {
    await this.replayReady;
    if (!isCapturePreference(capturePreference)) return { ok: false, error: 'Unknown capture mode.' };
    if (this.replayBusy || this.replayStopping) return { ok: false, error: 'Replay is busy. Try again.' };
    this.replayBusy = true;
    try {
      if (this.replay) {
        const changed = await this.offscreenRequest({ kind: 'replayvideo/preference', capturePreference });
        if (!changed?.ok) return { ok: false, error: 'Could not change the capture mode. Try again.' };
      }
      this.replayPreference = capturePreference;
      await chrome.storage.local.set({ replayCaptureMode: capturePreference });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: errMessage(error) };
    } finally { this.replayBusy = false; }
  }

  private async startReplay(tabId: number, preference?: CapturePreference) {
    await this.replayReady;
    if (this.current || this.replay || this.replayBusy || this.replayStopping) return { ok: false, error: 'Stop the current capture first.' };
    this.replayBusy = true;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!/^https?:/.test(tab.url ?? '')) throw new Error('Instant Replay requires an HTTP or HTTPS page.');
      if (preference !== undefined) {
        if (!isCapturePreference(preference)) throw new Error('Unknown capture mode.');
        this.replayPreference = preference;
      }
      const settings = { ...makeDefaultSettings(), ...await this.loadDefaultSettings(), redactionEnabled: true };
      if (this.current) throw new Error('A recording started. Stop it before enabling replay.');
      const replay = new ReplayCapture(tabId, settings);
      this.replay = replay;
      this.replayStartedAt = Date.now();
      this.replayTabs.visit(tabId, sessionUrl(tab.url ?? '', settings), this.replayStartedAt);
      this.replayError = undefined;
      await chrome.storage.session.set({ instantReplayTab: tabId });
      await this.attachForReplay(tabId);
      await this.addReplayScripts(tabId);
      // Stopping already told the page to stop; do not switch it on again.
      if (this.replay !== replay) throw new Error('Replay was interrupted.');
      await sendToTab(tabId, { kind: 'content/setActive', active: true, replay: true, hoverDwellMs: settings.hoverDwellMs });
      if (this.replay !== replay) throw new Error('Replay was interrupted.');
      await this.ensureOffscreen();
      // The video takes the shape of the page's own viewport, so it has no bars.
      const size = await this.tabCaptureSize(tabId);
      if (this.replay !== replay) throw new Error('Replay was interrupted.');
      const started = await this.offscreenRequest({
        kind: 'replayvideo/start',
        tabId,
        capturePreference: this.replayPreference,
        size: size ?? { width: tab.width ?? 0, height: tab.height ?? 0 },
      });
      if (this.replay !== replay) throw new Error('Replay was interrupted.');
      if (!started?.ok) throw new Error(started?.error ?? 'Replay video could not start.');
      this.replayVideoOn = true;
      const visited = new Set([tabId]);
      this.handoff = new TabHandoff(tabId, async target => {
        const tab = await chrome.tabs.get(target);
        if (!tab.active || !/^https?:/.test(tab.url ?? '')) throw new Error('Open a website in the linked tab first.');
        if (this.replay !== replay) throw new Error('Replay was interrupted.');
        // Chrome repeats a tab's old console messages when the debugger attaches.
        // They are new only the first time replay sees the tab.
        const arriving: ArrivingTab = { capture: replay.prepareTab(target), consoleToo: !visited.has(target) };
        this.arriving = arriving;
        try {
          await this.attachForReplay(target);
          await this.addReplayScripts(target);
          const latest = await chrome.tabs.get(target);
          if (!latest.active || !/^https?:/.test(latest.url ?? '')) throw new Error('Linked tab is no longer active.');
          if (this.replay !== replay) throw new Error('Replay was interrupted.');
          const previous = replay.tabId;
          await chrome.storage.session.set({instantReplayTab:target});
          if (this.replay !== replay) throw new Error('Replay was interrupted.');
          replay.switchTab(arriving.capture);
          // Replay did not see this page load, or the user is back on it.
          this.replayTabs.visit(target, sessionUrl(latest.url ?? '', settings), Date.now());
          replay.add({ type: 'nav', tabId: target, payload: { url: latest.url ?? '' } });
          this.arriving = undefined;
          visited.add(target);
          void this.offscreenRequest({ kind: 'replayvideo/tab', tabId: target });
          await sendToTab(target,{kind:'content/setActive',active:true,replay:true,hoverDwellMs:settings.hoverDwellMs});
          await sendToTab(previous,{kind:'content/setActive',active:false});
          await this.release(previous);
        } catch (error) {
          this.arriving = undefined;
          arriving.capture.clear();
          await this.release(target);
          throw error;
        }
      });
      this.startHeartbeat();
      return { ok: true };
    } catch (error) {
      await this.stopReplay();
      return { ok: false, error: errMessage(error) };
    } finally { this.replayBusy = false; }
  }

  private async releaseReplayVideo(): Promise<void> {
    await this.offscreenCreating?.catch(() => {});
    await this.offscreenRequest({ kind: 'replayvideo/stop' });
    if (!this.current && !this.micOn && !this.videoOn) await this.closeOffscreen().catch(() => {});
  }

  private stopReplay(): Promise<{ ok: true }> {
    if (this.replayStopping) return this.replayStopping;
    const replay = this.replay;
    if (!replay) return Promise.resolve({ ok: true });
    this.replay = null;
    this.replayVideoOn = false;
    const drained = this.handoff?.dispose();
    this.handoff = undefined;
    this.replayTabs.clear();
    this.arriving?.capture.clear();
    this.arriving = undefined;
    replay.clear();
    forgetTyped();
    if (!this.current) this.stopHeartbeat();
    this.replayStopping = (async () => {
      await Promise.all([this.releaseReplayVideo(), drained]);
      await sendToTab(replay.tabId, { kind: 'content/setActive', active: false });
      await this.release(replay.tabId);
      await chrome.storage.session.remove('instantReplayTab');
      return { ok: true as const };
    })().finally(() => { this.replayStopping = undefined; });
    return this.replayStopping;
  }

  private async saveReplay() {
    if (!this.replay || this.replayBusy) return { ok: false, error: 'Instant Replay is not ready.' };
    this.replayBusy = true;
    try {
      const replay = this.replay;
      replay.flush();
      const now = Date.now();
      const startedAt = Math.max(this.replayStartedAt, now - REPLAY_WINDOW_MS);
      const id = newId('ses');
      // Something typed can become known after a request that sent it.
      const events = replay.buffer.snapshot(id, startedAt, now).map((event) =>
        ({ ...event, payload: typed.cleanEvent(event.type, event.payload, event.t + startedAt) }) as SessionEvent);
      const tabs = this.replayTabs.snapshot(startedAt, now);
      const session: Session = { id, name: 'Instant Replay', startedAt, endedAt: now,
        initialUrl: this.replayTabs.initialUrl(startedAt), tabs,
        settings: replay.settings, status: 'stopped', counts: {}, assetBytes: 0 };
      const saved = await this.offscreenRequest({ kind: 'replayvideo/save', start: startedAt, end: now });
      if (!saved?.url || saved.origin === undefined) throw new Error(saved?.error ?? 'Replay video is still starting.');
      const origin = saved.origin;
      // The offscreen document holds the file; a blob address is readable here.
      const blob = await (await fetch(saved.url)).blob();
      const assetId = newId('asset');
      session.assetBytes = blob.size;
      events.push({ id:newId('evt'), sessionId:id, t:origin-startedAt, type:'video-segment', importance:60,
        payload:{assetId,tStart:origin-startedAt,tEnd:now-startedAt} });
      events.push({ id: newId('evt'), sessionId: id, t: now - startedAt, type: 'session-note', importance: 70, protected: true,
        payload: { kind: 'info', text: 'Instant Replay: network metadata only; unfinished requests may have no status. Includes silent tab video. Network headers and bodies are excluded.' + (replay.buffer.dropped ? ` Memory limits dropped ${replay.buffer.dropped} events during capture.` : '') + (saved.summary ? ' ' + saved.summary : '') } });
      for (const event of events) session.counts[event.type] = (session.counts[event.type] ?? 0) + 1;
      await saveReplaySession(session, events, {
        id: assetId, sessionId: id, kind: 'video', mime: blob.type, size: blob.size, blob,
      });
      broadcast({ kind: 'session/updated', session });
      return { ok: true, session };
    } catch (error) { return { ok: false, error: errMessage(error) }; }
    finally { this.replayBusy = false; }
  }

  // --- session state ---
  private current: Session | null = null;
  private sessionStartEpoch = 0;
  private paused = false;
  private micOn = false;
  private videoOn = false;
  /** Videos being started now. */
  private videoStarting = 0;
  /** Microphones being started now. */
  private micStarting = 0;
  /** The tab the video shows. */
  private videoTabId?: number;
  private annotating = false;
  /** The tab with the markup editor. */
  private annotatingTabId?: number;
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
  /** Done when a recording from before the worker's start was looked for. */
  private found: Promise<unknown> = Promise.resolve();
  private stopping: Promise<{ ok: boolean }> | undefined;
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

  // --- navigation listeners (bound refs so we can unregister) ---
  private navRegistered = false;

  // --- transcription queue ---
  private readonly transcribing = new Set<string>();
  private readonly transQueue: { sessionId: string; event: SessionEvent }[] = [];
  private transRunning = false;
  private transDone = 0;
  private transTotal = 0;

  // --- capture modules ---
  private readonly dbg: DebuggerManager;
  /** Live pictures of the recorded tab, for the recorder page. */
  private readonly feed: LiveFeed;
  private readonly network: NetworkCapturer;
  private readonly console: ConsoleCapturer;
  private readonly screenshots: ScreenshotScheduler;
  private readonly multitab: MultiTabTracker;

  constructor() {
    this.dbg = new DebuggerManager();
    const pictures = new BroadcastChannel(FEED_CHANNEL);
    this.feed = new LiveFeed({
      send: (tabId, method, params) => this.dbg.send(tabId, method, params),
      deliver: (message) => pictures.postMessage(message),
    });

    this.network = new NetworkCapturer({
      send: (tabId, method, params) => this.dbg.send(tabId, method, params),
      getSettings: () => this.activeSettings(),
      emit: (raw) => this.recordEvent(raw),
      storeBodyAsset: this.storeBodyAsset,
      sessionStart: () => this.sessionStartEpoch,
      typed,
    });

    this.console = new ConsoleCapturer(
      (raw) => this.recordEvent(raw),
      () => this.activeSettings(),
    );

    this.screenshots = new ScreenshotScheduler({
      captureScreenshot: (tabId, quality) =>
        protectedFrame(tabId, quality),
      getSettings: () => this.activeSettings(),
      emit: (raw) => this.recordEvent(raw),
      storeScreenshot: this.storeScreenshot,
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
    chrome.tabs.onRemoved.addListener(id => { forgetTab(id); void chrome.storage.session.remove('privacy-document-' + id); });
    // Only tabs a page opens itself (links, window.open) count as linked.
    // tabs.onCreated's openerTabId is also set for ordinary new tabs.
    chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => {
      this.handoff?.tabOpened({ id: tabId, openerTabId: sourceTabId });
      this.followTab(tabId);
    });
    chrome.tabs.onRemoved.addListener(id => {
      if (!this.handoff) return;
      this.replayTabs.close(id, Date.now());
      // A linked tab can close in the background while the debugger has
      // already detached from the previous tab. No further detach will fire.
      if (!this.handoff.tabClosed(id)) {
        this.replayError = 'Instant Replay was interrupted. Unsaved activity was cleared.';
        void this.stopReplay();
      }
    });
    // Replay follows the user between linked tabs automatically. A tab that is
    // still loading is followed once it has a website address.
    chrome.tabs.onActivated.addListener(({ tabId }) => this.followTab(tabId));
    chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
      if (this.replay?.tabId === tabId && change.url && /^https?:/.test(change.url)) {
        this.replayTabs.visit(tabId, sessionUrl(change.url, this.replay.settings), Date.now());
      }
      if (this.handoff && tab.active && (change.status === 'complete' || change.url)) void this.followIfInFront(tab);
    });
    // Page changes of the replayed tab. A recording listens for its own, see registerNavListeners.
    const addPage = ({ frameId, url }: { frameId: number; url: string }, change: RawEvent) => {
      if (frameId === 0 && /^https?:/.test(url)) this.replay?.add(change);
    };
    const { onCommitted, onHistoryStateUpdated, onReferenceFragmentUpdated } = chrome.webNavigation;
    onCommitted.addListener((page) =>
      addPage(page, { type: 'nav', tabId: page.tabId, payload: { url: page.url, transitionType: page.transitionType } }));
    onHistoryStateUpdated.addListener((page) =>
      addPage(page, { type: 'spa-route', tabId: page.tabId, payload: { url: page.url, method: 'pushState' } }));
    onReferenceFragmentUpdated.addListener((page) =>
      addPage(page, { type: 'spa-route', tabId: page.tabId, payload: { url: page.url, method: 'replaceState' } }));
    // Moving between windows activates no tab.
    chrome.windows.onFocusChanged.addListener((windowId) => {
      if (!this.handoff || windowId === chrome.windows.WINDOW_ID_NONE) return;
      void chrome.tabs.query({ active: true, windowId }).then(([tab]) => {
        if (tab?.id !== undefined) this.followTab(tab.id);
      }, () => {});
    });
    // A new page has none of the styles added to the one before.
    chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
      if (frameId === 0 && this.feed.isOpen(tabId)) void chrome.scripting.insertCSS({ target: { tabId }, ...NO_BOUNCE }).catch(() => {});
    });
    this.replayReady = this.recoverReplay();
    // CDP fan-out: one shared listener in DebuggerManager, routed here.
    this.dbg.onEvent((tabId, method, params) => {
      if (this.feed.handle(tabId, method, params)) return;
      if (this.replay) {
        const arriving = this.arriving;
        if (this.replay.tabId === tabId) this.replay.handle(method, params);
        else if (arriving?.capture.tabId === tabId && (arriving.consoleToo || method.startsWith('Network.'))) {
          arriving.capture.handle(method, params);
        }
        return;
      }
      if (method.startsWith('Network.')) {
        this.network.handle(tabId, method, params);
      } else if (CONSOLE_METHODS.has(method) && !this.paused) {
        this.console.handle(tabId, method, params);
      }
    });
    this.dbg.onDetach((tabId, reason) => {
      this.feed.lost(tabId);
      void this.closeFeed(tabId);
      if (this.replay?.tabId === tabId) {
        // The followed linked tab was closed: the last two minutes are kept and
        // replay goes on when the user is back on another linked tab.
        if (reason === 'target_closed' && this.handoff?.tabClosed(tabId)) {
          this.replayTabs.close(tabId, Date.now());
          void chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
            if (tab?.id !== undefined) this.followTab(tab.id);
          }, () => {});
          return;
        }
        this.replayError = 'Instant Replay was interrupted. Unsaved activity was cleared.';
        void this.stopReplay();
      } else this.onDebuggerDetach(tabId, reason);
    });

    // Typed request/response messaging.
    onMessage((msg, sender) => this.handleMessage(msg, sender));

    // Keyboard commands.
    chrome.commands.onCommand.addListener((command) => {
      void this.onCommand(command);
    });

    // Heartbeat: flush the event buffer + persist counts while recording.
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name !== HEARTBEAT_ALARM) return;
      this.replay?.prune();
      this.replayTabs.prune(Date.now() - REPLAY_WINDOW_MS);
      void this.writer?.flush().catch(() => {});
      void this.persistSession();
    });

    chrome.action.onClicked.addListener((tab) => {
      if (tab.id !== undefined) this.onToolbarClick(tab.id);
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
      payload: session.settings.redactionEnabled ? typed.cleanEvent(type, raw.payload, at, Date.now()) : raw.payload,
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
    if (!this.paused && !this.hasEnded(session)) this.screenshots.onEvent(event);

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
    await this.replayReady;
    if (this.current || this.replay || this.replayBusy || this.replayStopping) {
      return { ok: false, error: 'Stop the current capture before starting a recording.' };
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
    // A tab has no address until its first page is there.
    const url = tab.url || tab.pendingUrl || '';

    const now = Date.now();
    const primary: TabInfo = {
      tabId,
      url: sessionUrl(url, settings),
      title: sessionTitle(tab.title ?? '', settings),
      role: 'primary',
      attached: false,
      attachedAt: now,
    };
    const session: Session = {
      id: newId('ses'),
      name: sessionNameFor({ url, title: primary.title }, now),
      startedAt: now,
      initialUrl: primary.url,
      tabs: [primary],
      settings,
      status: 'recording',
      counts: {},
      assetBytes: 0,
    };

    // Another start can have come first.
    if (this.current) return { ok: false, error: 'Stop the current capture before starting a recording.' };
    if (this.replay || this.replayBusy || this.replayStopping) return { ok: false, error: 'Stop Instant Replay before recording.' };

    // Prime in-memory state before capture can fire.
    forgetTyped();
    this.current = session;
    this.lastStopped = null;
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

    try {
      await createSession(session);
    } catch (e) {
      // There is no recording, so it must not block the next one.
      if (this.current === session) this.current = this.writer = null;
      throw e;
    }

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
    }
    if (this.hasEnded(session)) {
      // Stop only detached what was attached by then.
      await this.release(tabId);
      return { ok: true, session };
    }
    this.lastError = degradedReason;
    // What comes next can wait for a slow page.
    this.broadcastState();

    this.multitab.start();
    this.registerNavListeners();
    this.startHeartbeat();

    await this.ensureContentScripts(tabId);
    if (this.hasEnded(session)) return { ok: true, session };
    await sendToTab(tabId, { kind: 'content/setActive', active: true, hoverDwellMs: session.settings.hoverDwellMs });
    await this.persistSession();
    this.broadcastState();

    // Always begin with a screenshot of the starting page, regardless of the
    // screenshot policy. Best-effort: silently skipped if deep capture is
    // unavailable (no debugger attached).
    if (!degradedReason) {
      await this.screenshots.capture(tabId, 'nav', 'Session start');
    }

    if (degradedReason) {
      this.recordEvent({
        type: 'session-note',
        tabId,
        payload: {
          kind: 'warning',
          text: `Deep capture unavailable (network/console/screenshots off): ${degradedReason}. Interactions, navigation, voice, annotations and files are still being recorded.`,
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
    const session = this.current;
    if (!session) return;
    let prefs: Record<string, unknown> = {};
    try {
      prefs = await chrome.storage.local.get([
        STORAGE_KEYS.videoFromStart,
        STORAGE_KEYS.micFromStart,
      ]);
    } catch {
      return;
    }
    if (prefs[STORAGE_KEYS.videoFromStart] === true && !this.hasEnded(session)) {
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
    if (prefs[STORAGE_KEYS.micFromStart] === true && !this.hasEnded(session) && !this.micOn) {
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
        url: '',
        title: '',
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
      // As in start().
      if (this.hasEnded(session)) return this.release(tabId);

      // What is opened during a pause is not part of the recording: see noteWhereTabsAre().
      if (!this.paused) Object.assign(info, { url: sessionUrl(url, session.settings), title: sessionTitle(tab?.title ?? '', session.settings) });
      session.tabs.push(info);

      await this.ensureContentScripts(tabId);
      if (this.hasEnded(session)) return;
      await sendToTab(tabId, { kind: 'content/setActive', active: true, hoverDwellMs: session.settings.hoverDwellMs });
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

  /** Stop can be pressed twice. */
  private stop(): Promise<{ ok: boolean }> {
    this.stopping ??= this.finish().finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  private async finish(): Promise<{ ok: boolean }> {
    const session = this.current;
    if (!session) return { ok: false };

    session.status = 'stopping';
    this.broadcastState();

    // Don't trust the in-memory flags: the offscreen document can still be
    // recording. If it exists, flush both recorders
    // unconditionally — video BEFORE mic, and only close the document after
    // both stop handshakes, so no in-flight segment is killed.
    if (this.videoOn || this.micOn || (await this.hasOffscreen())) {
      await this.sendToOffscreen({ kind: 'video/stop' });
      await this.sendToOffscreen({ kind: 'audio/stop' });
      this.videoOn = false;
      this.micOn = false;
      this.micStreaming = false;
      await this.closeOffscreen().catch(() => {});
    }

    // Emit any still-open websockets (e.g. a chat socket) WITH their accumulated
    // frames before we detach — otherwise the conversation is lost. The same for
    // requests that never got an answer, and for the last console message.
    this.console.flush();
    await this.network.flushOpen().catch(() => {});

    await this.writer?.flush().catch(() => {});

    // All tabs at once, because each frozen one takes a while.
    await Promise.all(this.dbg.attachedTabs().map((t) => this.release(t).catch(() => {})));
    // Requests whose body never came are stored without it when the debugger leaves.
    await inTime(this.network.allFinished()).catch(() => {});
    this.multitab.stop();
    this.unregisterNavListeners();
    this.stopHeartbeat();

    await Promise.all(session.tabs.map((t) => sendToTab(t.tabId, { kind: 'content/setActive', active: false })));
    // Without the tabs that were only there during a pause.
    session.tabs = session.tabs.filter((t) => t.url || t.role === 'primary');
    for (const t of session.tabs) t.attached = false;
    // Pages can send something until then.
    let saved = true;
    await this.writer?.flush().catch(() => { saved = false; });
    this.writer?.dispose();

    session.endedAt = Date.now();
    session.status = 'stopped';
    try {
      // Once more when it fails, because no later write makes up for it.
      await updateSession(session).catch(() => updateSession(session));
    } catch {
      saved = false;
      // Keeps the recording from going on after a restart: see rehydrate().
      const { id, status, endedAt } = session;
      await chrome.storage.session.set({ unsavedEnd: { id, status, endedAt } }).catch(() => {});
    }

    this.current = null;
    forgetTyped();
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
    this.lastError = saved ? undefined : 'The end of this recording could not be saved. Your disk may be full.';
    this.broadcastState();

    // Open the rendered report in a new tab so the user sees the result.
    if ((session.counts && Object.keys(session.counts).length > 0) || session.assetBytes > 0) {
      chrome.tabs.create({
        url: `${chrome.runtime.getURL('share.html')}?session=${session.id}`,
      }).catch(() => {});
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
    this.console.flush();
    this.paused = true;
    this.network.setPaused(true);
    this.screenshots.cancel();
    await this.setPointing(false);
    session.status = 'paused';
    // The offscreen doc may still be recording even when the flags are off;
    // pause/resume no-op when the respective recorder is idle, so send
    // unconditionally if it exists.
    if (this.micOn || this.videoOn || (await this.hasOffscreen())) {
      void this.sendToOffscreen({ kind: 'audio/pause' });
      // A video that is still starting is paused by setVideo once it runs.
      if (!this.videoStarting) void this.sendToOffscreen({ kind: 'video/pause' });
    }
    await this.persistSession();
    this.broadcastState();
    return { ok: true };
  }

  private async resume(): Promise<{ ok: boolean }> {
    const session = this.current;
    if (!session) return { ok: false };
    // Pressed twice: with video, going on takes a moment.
    if (!this.paused) return { ok: true };
    this.paused = false;
    this.network.setPaused(false);
    session.status = 'recording';
    // A page that loaded during the pause was told not to record.
    for (const { tabId } of session.tabs) {
      void sendToTab(tabId, { kind: 'content/setActive', active: true, resumed: true, hoverDwellMs: session.settings.hoverDwellMs });
    }
    if (this.micOn) void this.sendToOffscreen({ kind: 'audio/resume' });
    await this.noteWhereTabsAre(session);
    if (this.videoOn) await this.resumeVideo();
    await this.persistSession();
    this.broadcastState();
    return { ok: true };
  }

  /** Turns video off when the tab it shows is gone, also when it closed while the video was starting. */
  private async endVideoOfClosedTab(tabId: number): Promise<void> {
    const exists = await chrome.tabs.get(tabId).then(() => true, () => false);
    if (exists || !this.videoOn || this.videoTabId !== tabId) return;
    this.videoTabId = undefined;
    this.recordEvent({
      type: 'session-note',
      payload: { kind: 'info', text: 'Video stopped because its tab was closed. Turn video on again to record another tab.' },
    });
    await this.setVideo(false);
  }

  /** After a pause or a gap. Where the tabs went during it is not part of the recording, but where they are now is. */
  private async noteWhereTabsAre(session: Session): Promise<void> {
    for (const info of session.tabs) {
      const tab = await chrome.tabs.get(info.tabId).catch(() => undefined);
      if (this.paused || this.hasEnded(session)) return;
      const url = sessionUrl(tab?.url ?? '', session.settings);
      if (!url || url === info.url) continue;
      Object.assign(info, { url, title: sessionTitle(tab?.title ?? '', session.settings) });
      this.recordEvent({ type: 'nav', tabId: info.tabId, payload: { url } });
    }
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
      this.videoTabId = tabId;
      const streamId = await this.getTabStreamId(tabId).catch(() => '');
      const res = await this.sendToOffscreen({
        kind: 'video/resume',
        tabId, streamId,
        size: await this.tabCaptureSize(tabId),
        // Tab audio is captured by default; acquireStream falls back to
        // video-only when the tab has no capturable audio.
        audio: true,
      });
      if (!res || !res.ok) {
        throw new Error((res && res.error) || 'Video capture did not resume.');
      }
      // Paused again while the video was starting.
      if (this.paused) await this.sendToOffscreen({ kind: 'video/pause' });
      else await this.endVideoOfClosedTab(tabId);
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
        payload: { kind: 'warning', text: NOTHING_ATTACHED },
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
    this.recordEvent({
      type: 'tab-closed',
      tabId,
      payload: { url: info.url, title: info.title },
    });
    // A paused video picks another tab when recording resumes.
    if (!this.paused) void this.endVideoOfClosedTab(tabId).catch(() => {});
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

  /**
   * Keep the registry current so tab-switch/tab-closed events report where the
   * tab actually is, not where it was at adopt time (noopener tabs adopt with
   * only a hint URL, before the navigation commits). Gives the address to record.
   */
  private moved({ tabId, url: address }: { tabId: number; url: string }): string {
    const url = sessionUrl(address, this.current!.settings);
    const info = this.current!.tabs.find((t) => t.tabId === tabId);
    if (info && !this.paused) info.url = url;
    return url;
  }

  private readonly onNavCommitted = (
    details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  ): void => {
    if (details.frameId !== 0) return;
    if (!this.isSessionTab(details.tabId)) return;
    this.recordEvent({
      type: 'nav',
      tabId: details.tabId,
      payload: { url: this.moved(details), transitionType: details.transitionType },
    });
    // The markup editor went away with the page it was on.
    if (this.annotating && this.annotatingTabId === details.tabId) {
      this.annotating = false;
      this.broadcastState();
    }
  };

  private readonly onHistoryStateUpdated = (
    details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  ): void => {
    if (details.frameId !== 0) return;
    if (!this.isSessionTab(details.tabId)) return;
    this.recordEvent({
      type: 'spa-route',
      tabId: details.tabId,
      payload: { url: this.moved(details), method: 'pushState' },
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
      payload: { url: this.moved(details), method: 'replaceState' },
    });
  };

  private registerNavListeners(): void {
    if (this.navRegistered) return;
    this.navRegistered = true;
    chrome.webNavigation.onCommitted.addListener(this.onNavCommitted);
    chrome.webNavigation.onHistoryStateUpdated.addListener(this.onHistoryStateUpdated);
    chrome.webNavigation.onReferenceFragmentUpdated.addListener(
      this.onReferenceFragmentUpdated,
    );
  }

  private unregisterNavListeners(): void {
    if (!this.navRegistered) return;
    this.navRegistered = false;
    chrome.webNavigation.onCommitted.removeListener(this.onNavCommitted);
    chrome.webNavigation.onHistoryStateUpdated.removeListener(this.onHistoryStateUpdated);
    chrome.webNavigation.onReferenceFragmentUpdated.removeListener(
      this.onReferenceFragmentUpdated,
    );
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
    // Chrome can have started the worker for this very message.
    await this.found;
    switch (msg.kind) {
      case 'privacy/regions':
        if (!this.isRecording(msg.tabId, sender)) return { live: false } satisfies Regions;
        return this.regionsNow(msg);
      case 'feed/open':
        if (!this.isRecording(msg.tabId, sender) || !this.dbg.isAttached(msg.tabId)) return { ok: false };
        return this.openFeed(msg.tabId);
      case 'feed/refresh':
        if (sender.url === chrome.runtime.getURL('offscreen.html')) void this.feed.refresh(msg.tabId);
        return { ok: true };
      case 'feed/close':
        if (sender.url === chrome.runtime.getURL('offscreen.html')) await this.closeFeed(msg.tabId);
        return { ok: true };
      case 'privacy/masked':
        if (sender.tab?.id === undefined || sender.frameId !== 0) return { ok: false };
        await chrome.storage.session.set({ ['privacy-document-' + sender.tab.id]: msg.documentKey });
        return { ok: true };
      case 'replay/picture':
        if (!this.replay || !this.isRecording(msg.tabId, sender) || this.replayPreference === 'stream') return { reason: 'Capture error' };
        return this.replayPicture(this.replay);
      case 'replayvideo/failed':
        if (sender.url === chrome.runtime.getURL('offscreen.html') && this.replay) {
          this.replayError = 'Replay video interrupted: ' + msg.error;
          void this.stopReplay();
        }
        return { ok: true };
      case 'privacy/videoFrame':
        if (sender.url !== chrome.runtime.getURL('offscreen.html') || !this.current || !this.isSessionTab(msg.tabId))
          return {};
        return protectedFrame(msg.tabId, 80, { shot: this.debuggerShot });
      case 'replay/state':
        await this.replayReady;
        return {
          active: !!this.replay,
          videoOn: this.replayVideoOn,
          capturePreference: this.replayPreference,
          captureMode: this.replayMode(),
          pendingTabId: this.handoff?.pendingTabId,
          tabId: this.replay?.tabId,
          error: this.replayError,
        };
      case 'replay/follow':
        if (!this.handoff || this.replayBusy) return {ok:false,error:'Replay is busy.'};
        this.replayBusy = true;
        try { await this.handoff.accept(); return {ok:true}; }
        catch(error) { return {ok:false,error:errMessage(error)}; }
        finally { this.replayBusy = false; }
      case 'replay/stay': this.handoff?.decline(); return {ok:true};
      case 'replay/preference': return this.setReplayPreference(msg.capturePreference);
      case 'replay/start': return this.startReplay(msg.tabId, msg.capturePreference);
      case 'replay/stop':
        if (this.replayBusy) return { ok: false };
        return this.stopReplay();
      case 'replay/save': return this.saveReplay();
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
        if (this.replay) {
          this.replay.add({ ...msg.event, tabId: sender.tab?.id });
          return { ok: true };
        }
        if (this.paused) return { ok: true };
        // A page left switched on by an interrupted replay is not part of the recording.
        // Neither is a page outside of any tab, as in another extension's side panel.
        if (sender.tab?.id === undefined || !this.isSessionTab(sender.tab.id)) return { ok: true };
        const raw = { ...msg.event, tabId: msg.event.tabId ?? sender.tab?.id };
        this.recordEvent(raw);
        return { ok: true };
      }
      case 'capture/typed': {
        const tabId = sender.tab?.id;
        const isRecorded = tabId !== undefined && (this.replay ? this.replay.tabId === tabId : !!this.current && this.isSessionTab(tabId));
        if (!isRecorded || !this.activeSettings().redactionEnabled) return { ok: true };
        if (typed.add(msg.values, msg.at) && this.current) await chrome.storage.session.set({ [TYPED_KEY]: typed.settled });
        return { ok: true };
      }
      case 'capture/fileBlob':
        if (this.paused) return { ok: true };
        return this.handleFileBlob(msg.event, msg.dataUrl, sender);

      // --- content handshake / annotation ---
      case 'content/hello': {
        const tabId = sender.tab?.id;
        const hoverDwellMs = (this.replay ?? this.current)?.settings.hoverDwellMs;
        if (this.replay && this.replay.tabId === tabId) return { active: true, recorded: true, replay: true, annotating: false, pointing: false, micOn: false, hoverDwellMs };
        const recorded =
          !!this.current && tabId !== undefined && this.isSessionTab(tabId);
        // The markup editor also covers the frames of its page, but a new page has none.
        const annotating = this.annotating && this.annotatingTabId === tabId && sender.frameId !== 0;
        return { active: recorded && !this.paused, recorded, annotating, pointing: this.pointing && !this.paused, micOn: this.micOn, hoverDwellMs };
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
        try { if (msg.on) await this.vocabularyReady; await this.setMic(msg.on); return { ok: this.micOn === msg.on, micOn: this.micOn, error: this.lastError }; }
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
      });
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
      const attached = await this.attachAudioToSegment(session.id, asset.id);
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
    if (!session || msg.sessionId !== session.id) return { ok: false };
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
  ): Promise<boolean> {
    await this.writer?.flush();
    const events = await getEvents(sessionId);
    // Prefer narration, so the report plays the audio beside it. A recording of
    // dictation alone keeps its audio on a dictation segment, which already has
    // its transcript and stays out of narration.
    const unattached = events.filter((e) => e.type === 'voice-segment' && !e.payload.assetId);
    const target = unattached.find((e) => !isDictatedSpeech(e)) ?? unattached[0];
    if (!target || target.type !== 'voice-segment') return false;
    target.payload.assetId = assetId;
    await appendEvents([target]);
    return true;
  }

  // --------------------------------------------------------------------------
  // Commands (keyboard shortcuts)
  // --------------------------------------------------------------------------

  /**
   * Toolbar click: opens the side panel for that tab. The click is also what
   * lets Chrome grant the sound of that tab to a recording.
   */
  private onToolbarClick(tabId: number): void {
    void chrome.sidePanel.open({ tabId }).catch(() => {});
  }

  private async onCommand(command: string): Promise<void> {
    await this.found;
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
    this.annotatingTabId = tabId;
    if (tabId >= 0) {
      if (this.annotating) {
        // Freeze the current view and hand it to the editor to annotate. This
        // avoids drawing on a moving page and lets the editor work on a stable
        // image.
        const image = await this.captureTabImage(tabId).catch(() => undefined);
        // Meanwhile the page can be another one, or the editor closed again.
        if (!this.annotating || this.annotatingTabId !== tabId) return this.annotating;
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
    const {data} = await protectedFrame(tabId,90);
    return 'data:image/jpeg;base64,' + data;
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

  /** Whether a recording was stopped, or replaced, while something for it was starting. */
  private hasEnded(session: Session): boolean {
    return this.current !== session || session.status === 'stopping';
  }

  /** The offscreen document is shared: close it only when neither video nor microphone needs it. */
  private async closeUnusedOffscreen(): Promise<void> {
    if (this.videoOn || this.videoStarting || this.micOn || this.micStarting) return;
    await this.closeOffscreen().catch(() => {});
  }

  private async setMic(on: boolean): Promise<void> {
    if (on === this.micOn) return;
    if (on) {
      const session = this.current;
      if (!session) throw new Error('No active session to narrate.');
      if (!(await this.isMicGranted())) {
        await this.requestMicPermission();
      }
      if (this.hasEnded(session)) return;
      this.micStarting += 1;
      const res = await (async () => {
        await this.ensureOffscreen();
        // Hand the transcription config to the offscreen doc so it can stream live
        // (Deepgram). Await the getUserMedia result: only claim the mic is on if
        // recording actually started.
        const config = await this.loadTranscriptionConfig();
        if (this.hasEnded(session)) return { ok: false, error: 'The recording has ended.' };
        return this.sendToOffscreen({
          kind: 'audio/start',
          sessionId: session.id,
          startedAt: this.sessionStartEpoch,
          transcription: config ? { ...config, keyterms: this.pageKeyterms } : null,
          dictating: !!this.dictationTarget,
        });
      })().finally(() => { this.micStarting -= 1; });
      if (this.hasEnded(session)) {
        // Stop can come before there was a microphone to stop. Leave a next recording's alone.
        if (this.micOn || this.micStarting) return;
        await this.sendToOffscreen({ kind: 'audio/stop' });
        await this.closeUnusedOffscreen();
        return;
      }
      if (res && res.ok) {
        this.micOn = true;
        this.micStreaming = res.streaming === true;
        this.lastError = undefined;
      } else {
        this.micOn = false;
        this.micStreaming = false;
        this.lastError =
          (res && res.error) || 'Could not start the microphone.';
        await this.closeUnusedOffscreen();
      }
    } else {
      // Await the stop handshake so the offscreen has emitted + delivered its
      // final segment BEFORE we tear the document down (otherwise the last
      // up-to-30s of narration is lost to the destroy-before-flush race).
      await this.sendToOffscreen({ kind: 'audio/stop' });
      this.micOn = false;
      this.micStreaming = false;
      await this.closeUnusedOffscreen();
    }
    this.broadcastState();
  }

  /**
   * Toggle tab video capture, mirroring `setMic`. Turning on resolves the
   * active session tab and hands it to the shared offscreen document, with a
   * tabCapture stream id for the tab's sound when Chrome grants one. Turning
   * off awaits the stop handshake so the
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
      const ended = () => this.hasEnded(session);
      this.videoStarting += 1;
      this.videoTabId = tabId;
      const res = await (async () => {
        const streamId = await this.getTabStreamId(tabId).catch(() => '');
        const size = await this.tabCaptureSize(tabId);
        if (!ended()) await this.ensureOffscreen();
        if (ended()) return { ok: false, error: 'The recording has ended.' };
        return this.sendToOffscreen({
          kind: 'video/start',
          tabId, sessionId: session.id,
          size,
          startedAt: this.sessionStartEpoch,
          streamId,
          // Tab audio is captured by default; acquireStream falls back to
          // video-only when the tab has no capturable audio.
          audio: true,
        });
      })().finally(() => { this.videoStarting -= 1; });
      if (ended()) {
        // Stop can come before there was a video to stop. Leave a next recording's video alone.
        if (this.videoOn || this.videoStarting) return;
        await this.sendToOffscreen({ kind: 'video/stop' });
        await this.closeUnusedOffscreen();
        return;
      }
      if (res && res.ok) {
        this.videoOn = true;
        this.lastError = undefined;
        if (this.paused) await this.sendToOffscreen({ kind: 'video/pause' });
        else await this.endVideoOfClosedTab(tabId);
      } else {
        this.videoOn = false;
        await this.closeUnusedOffscreen();
        throw new Error(
          (res && res.error) || 'Could not start tab video capture.',
        );
      }
    } else {
      // Await the stop handshake: the offscreen must deliver the final video
      // segment before the document may be destroyed.
      await this.sendToOffscreen({ kind: 'video/stop' });
      this.videoOn = false;
      await this.closeUnusedOffscreen();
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
      if (!tabCapture || typeof tabCapture.getMediaStreamId !== 'function') {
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

  private async ensureOffscreen(): Promise<void> {
    if (this.offscreenCreating) return this.offscreenCreating;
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
    // Instant Replay encodes its video in this document.
    if (this.replay) return;
    // Live pictures were only for this document.
    await Promise.all(this.feed.openTabs().map((tabId) => this.closeFeed(tabId)));
    if (await this.hasOffscreen()) await chrome.offscreen.closeDocument();
  }

  private async hasOffscreen(): Promise<boolean> {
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
        await this.ensureOffscreen();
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
        },
      } as SessionEvent;
      await appendEvents([updated]);
      this.updateRecent(updated);
    } catch (e) {
      const failed = transcriptionFailure(payload, e);
      failure = failed.transcriptionError;
      const updated = { ...event, payload: failed } as SessionEvent;
      await appendEvents([updated]).catch(() => {});
      this.updateRecent(updated);
    } finally {
      const targetId = this.dictationJobs.get(event.id);
      if (targetId) {
        this.dictationJobs.delete(event.id);
        this.sendDictationStatus(targetId, failure);
      }
    }
  }

  private async transcribePending(sessionId: string): Promise<void> {
    try {
      const events = await getEvents(sessionId);
      for (const e of events) {
        if (e.type !== 'voice-segment') continue;
        const p = e.payload as VoiceSegmentPayload;
        if (!p.transcriptionError && (p.transcript === null || p.transcript === undefined)) {
          this.enqueueTranscription(e, sessionId);
        }
      }
    } catch {
      /* best-effort */
    }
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
  ): Promise<{ assetId: string; size: number }> => {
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
    // Nobody could see or delete an asset without a recording.
    if (!this.current) throw new Error('The recording has ended.');
    const asset: Asset = {
      id: newId('ast'),
      sessionId: this.current.id,
      kind,
      mime: mime || blob.type || 'application/octet-stream',
      size: blob.size,
      blob,
    };
    await putAsset(asset);
    if (this.current) this.current.assetBytes += asset.size;
    return asset;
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
      await inTime(chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: [
          'content-scripts/privacy.js',
          'content-scripts/interactions.js',
          'content-scripts/annotations.js',
          'content-scripts/point-annotations.js',
          'content-scripts/file-capture.js',
        ],
        // Otherwise Chrome waits for the page to finish loading.
        injectImmediately: true,
      }));
    } catch {
      /* Restricted page, no host access, or no page yet, which gets the scripts when it comes. Capture degrades, not fatal. */
    }
  }

  // --------------------------------------------------------------------------
  // Rehydration after a service-worker restart
  // --------------------------------------------------------------------------

  /** Takes over the recording that was running before the worker was started again. */
  private async findRecording(): Promise<Session | undefined> {
    const sessions = await listSessions();
    // A recording whose end could not be saved only looks as if it were running.
    const { unsavedEnd, [TYPED_KEY]: typedBefore } =
      (await chrome.storage.session.get(['unsavedEnd', TYPED_KEY])) as { unsavedEnd?: Partial<Session>; [TYPED_KEY]?: string[] };
    const ended = sessions.find((s) => s.id === unsavedEnd?.id && s.status !== 'stopped');
    if (ended) await updateSession(Object.assign(ended, unsavedEnd)).catch(() => {});
    const live = sessions.find(
      (s) => s.status === 'recording' || s.status === 'paused',
    );
    if (!live) return;

    typed.restore(typedBefore ?? []);
    this.current = live;
    this.sessionStartEpoch = live.startedAt;
    this.paused = live.status === 'paused';
    this.micOn = false;
    this.videoOn = false;
    this.annotating = false;
    this.pointing = false;
    this.recent = [];
    this.lastError = undefined;
    this.lastAnnotationShot = undefined;
    this.writer = new EventWriter();
    this.network.reset();
    this.network.setPaused(this.paused);
    this.console.reset();
    this.screenshots.reset();

    const primary =
      live.tabs.find((t) => t.role === 'primary') ?? live.tabs[0];
    this.lastActiveSessionTab = primary?.tabId;

    // The offscreen doc survives SW restarts and may still be recording.
    const recorder = (await this.hasOffscreen())
      ? await this.offscreenRequest({ kind: 'recorder/state' })
      : undefined;
    if (recorder) {
      // A take that is paused while the recording is not has ended by itself.
      const isOn = (state: RecorderState) =>
        state === 'recording' || (state === 'paused' && this.paused);
      this.micOn = isOn(recorder.mic);
      this.micStreaming = recorder.streaming;
      this.videoOn = isOn(recorder.video);
      this.videoTabId = recorder.videoTabId;
    }
    return live;
  }

  private async rehydrate(): Promise<void> {
    if (this.current || this.rehydrating) return;
    // Synchronous flag: init() and onStartup/onInstalled can all fire rehydrate
    // on cold start; without this guard they race past the `await listSessions()`
    // and double-attach / emit duplicate rehydrate notes.
    this.rehydrating = true;
    try {
      const finding = this.findRecording();
      this.found = finding.catch(() => {});
      const live = await finding;
      if (!live || this.hasEnded(live)) return;

      // Best-effort re-attach to any surviving tab.
      for (const t of live.tabs) {
        try {
          await chrome.tabs.get(t.tabId);
          await this.dbg.attach(t.tabId);
          // As in start().
          if (this.hasEnded(live)) return await this.release(t.tabId);
          t.attached = true;
          t.attachedAt = Date.now();
          delete t.detachedAt;
          await this.ensureContentScripts(t.tabId);
          if (this.hasEnded(live)) return;
          await sendToTab(t.tabId, { kind: 'content/setActive', active: true, hoverDwellMs: live.settings.hoverDwellMs });
        } catch {
          t.attached = false;
          t.detachedAt ??= Date.now();
        }
      }
      if (this.hasEnded(live)) return;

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
      await this.noteWhereTabsAre(live);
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
    const recording =
      !!session &&
      (session.status === 'recording' || session.status === 'paused');
    // A recording that could not attach from the start has the reason in lastError.
    const detached =
      recording &&
      session.tabs.some((t) => t.detachedAt) &&
      !session.tabs.some((t) => t.attached);
    return {
      session,
      recentEvents: [...this.recent],
      recording,
      paused: this.paused,
      micOn: this.micOn,
      videoOn: this.videoOn,
      annotating: this.annotating,
      pointing: this.pointing,
      attachedTabIds: this.dbg.attachedTabs(),
      error: detached ? NOTHING_ATTACHED : this.lastError,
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
  void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  const orchestrator = new Orchestrator();
  orchestrator.init();
  // Test hook for the E2E suite (service-worker global only; not web-exposed).
  (globalThis as Record<string, unknown>).__srTest = (
    msg: RequestMessage,
    senderTabId?: number,
  ) => orchestrator.dispatchForTest(msg, senderTabId);
});
