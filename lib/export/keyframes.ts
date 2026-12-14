/**
 * Deterministic keyframe & stalled-action compiler.
 *
 * Distills a recorded session's raw event stream + deduplicated JPEG screenshots
 * into a compact `KeyframeIndex` (`keyframes.json`) designed for coding and
 * browser-automation agents:
 *   - Correlates novel visual states (`ahash` transitions) with preceding user/agent
 *     actions, runtime/network errors, markers, and scoped `KeyframeDomSnapshot`s.
 *   - Detects `stalled-action` interactions (clicking a button/control or pressing
 *     `Enter` when neither navigation nor a visual advance > `screenshotDedupThreshold`
 *     occurs within `STALL_WINDOW_MS`), reusing the active screenshot `assetId`
 *     and any folded `suppressedCaptures` DOM alerts without duplicating JPEG bytes.
 *   - Pure & deterministic: no `chrome`, DOM, or IndexedDB calls.
 */

import type {
  Asset,
  ElementDescriptor,
  KeyframeActionContext,
  KeyframeAnomalySummary,
  KeyframeDomSnapshot,
  KeyframeEntry,
  KeyframeIndex,
  KeyframeQueryOptions,
  KeyframeReason,
  Session,
  SessionEvent,
} from '@/lib/session/types';
import { hammingHex } from '@/lib/util/hash';

/** Window (ms) after an advancing click/Enter within which progress is expected. */
export const STALL_WINDOW_MS = 1500;

/** Maximum preceding actions attached to a single keyframe. */
const MAX_PRECEDING_ACTIONS = 8;

const NON_ADVANCING_INPUT_TYPES = new Set([
  'text',
  'email',
  'password',
  'search',
  'tel',
  'url',
  'number',
  'date',
  'datetime-local',
  'month',
  'time',
  'week',
]);

export interface BuildKeyframeIndexInput {
  session: Session;
  events: SessionEvent[];
  assets?: Asset[];
  /** Optional assetId -> zip-relative path map (from `buildBundle`). */
  pathById?: ReadonlyMap<string, string>;
  options?: KeyframeQueryOptions;
}

function mmss(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}${pad(m)}${pad(s)}` : `${pad(m)}${pad(s)}`;
}

function addReason(list: KeyframeReason[], reason: KeyframeReason): void {
  if (!list.includes(reason)) list.push(reason);
}

function toActionContext(e: SessionEvent): KeyframeActionContext | null {
  switch (e.type) {
    case 'click':
      return {
        eventId: e.id,
        t: e.t,
        type: 'click',
        descriptor: e.payload.descriptor,
      };
    case 'input':
      return {
        eventId: e.id,
        t: e.t,
        type: 'input',
        descriptor: e.payload.descriptor,
        detail: e.payload.redacted ? '«redacted»' : e.payload.value.slice(0, 80),
      };
    case 'key':
      return {
        eventId: e.id,
        t: e.t,
        type: 'key',
        ...(e.payload.descriptor ? { descriptor: e.payload.descriptor } : {}),
        detail: e.payload.key,
      };
    case 'nav':
      return {
        eventId: e.id,
        t: e.t,
        type: 'nav',
        detail: e.payload.url,
      };
    case 'spa-route':
      return {
        eventId: e.id,
        t: e.t,
        type: 'spa-route',
        detail: e.payload.url,
      };
    default:
      return null;
  }
}

function toAnomalySummary(e: SessionEvent): KeyframeAnomalySummary | null {
  if (e.type === 'error') {
    return {
      eventId: e.id,
      t: e.t,
      kind: 'error',
      summary: e.payload.message.slice(0, 200),
    };
  }
  if (e.type === 'console' && e.payload.level === 'error') {
    return {
      eventId: e.id,
      t: e.t,
      kind: 'console-error',
      summary: e.payload.text.slice(0, 200),
    };
  }
  if (e.type === 'net-request') {
    const p = e.payload;
    const isHttpErr = typeof p.status === 'number' && p.status >= 400;
    if (p.failed === true || isHttpErr) {
      const statusLabel =
        typeof p.status === 'number'
          ? String(p.status)
          : p.failureReason || 'FAILED';
      return {
        eventId: e.id,
        t: e.t,
        kind: 'http-error',
        summary: `${p.method} ${p.url} -> ${statusLabel}`.slice(0, 200),
        ...(typeof p.status === 'number' ? { status: p.status } : {}),
        url: p.url,
      };
    }
  }
  return null;
}

/**
 * True when an interaction is expected to advance or mutate UI state (clicking
 * a button, link, tab, option, or pressing Enter) rather than focusing a text field.
 */
function isCandidateAdvancingAction(e: SessionEvent): boolean {
  if (e.type === 'key') {
    return e.payload.key === 'Enter';
  }
  if (e.type !== 'click') return false;
  if (typeof e.payload.button === 'number' && e.payload.button !== 0) {
    return false;
  }

  const d: ElementDescriptor = e.payload.descriptor;
  const tag = d.tag.toLowerCase();
  if (tag === 'textarea' || tag === 'select') return false;
  if (tag === 'input') {
    // Plain text inputs focus on click; submit/button inputs trigger actions.
    const role = (d.role ?? '').toLowerCase();
    if (role === 'button' || role === 'combobox') return true;
    // Check selector/text heuristics when inputType isn't on ClickPayload.
    return Boolean(d.text && /^(submit|next|continue|apply|save|send|search|go)$/i.test(d.text.trim()));
  }
  if (
    d.role &&
    ['textbox', 'searchbox', 'spinbutton'].includes(d.role.toLowerCase())
  ) {
    return false;
  }
  return true;
}

async function blobToDataUrl(blob: Blob, fallbackMime: string): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  const mime = blob.type || fallbackMime || 'image/jpeg';
  return `data:${mime};base64,${btoa(binary)}`;
}

interface ActiveTabFrameState {
  assetId: string;
  width: number;
  height: number;
  ahash?: string;
  domSnapshot?: KeyframeDomSnapshot;
  shotEvent: Extract<SessionEvent, { type: 'screenshot' }>;
}

/**
 * Synchronous, pure keyframe compiler (no Blob I/O).
 */
export function compileKeyframeIndex(
  input: Omit<BuildKeyframeIndexInput, 'assets'>,
): KeyframeIndex {
  const { session, pathById, options } = input;
  const dedupThreshold = session.settings?.screenshotDedupThreshold ?? 5;

  // Stable ascending order by relative timestamp `t`.
  const ordered = input.events
    .map((event, idx) => ({ event, idx }))
    .sort((a, b) => a.event.t - b.event.t || a.idx - b.idx)
    .map((x) => x.event);

  const rawEntries: Array<Omit<KeyframeEntry, 'index'>> = [];
  const activeFrameByTab = new Map<number, ActiveTabFrameState>();

  let pendingActions: KeyframeActionContext[] = [];
  let pendingAnomalies: KeyframeAnomalySummary[] = [];
  let pendingMarkers: string[] = [];
  let sawNavSinceLastKeyframe = false;

  // Pre-index screenshot events with their computed visual delta on each tab.
  const shotDeltaById = new Map<string, number | undefined>();
  const lastHashScan = new Map<number, string>();
  for (const e of ordered) {
    if (e.type !== 'screenshot') continue;
    const tabKey = e.tabId ?? -1;
    const prevHash = lastHashScan.get(tabKey);
    const curHash = e.payload.ahash;
    if (prevHash !== undefined && curHash !== undefined) {
      shotDeltaById.set(e.id, hammingHex(curHash, prevHash));
    } else {
      shotDeltaById.set(e.id, undefined);
    }
    if (curHash !== undefined) {
      lastHashScan.set(tabKey, curHash);
    }
  }

  // Determine which candidate advancing actions stalled within STALL_WINDOW_MS.
  const stalledEventIds = new Set<string>();
  for (let i = 0; i < ordered.length; i += 1) {
    const ev = ordered[i]!;
    if (!isCandidateAdvancingAction(ev)) continue;

    const tabKey = ev.tabId ?? -1;
    // Find the active modal heading / URL right before this action, if known.
    let priorShot: Extract<SessionEvent, { type: 'screenshot' }> | undefined;
    for (let p = i - 1; p >= 0; p -= 1) {
      const prev = ordered[p]!;
      if (prev.type === 'screenshot' && (prev.tabId ?? -1) === tabKey) {
        priorShot = prev;
        break;
      }
    }

    let advanced = false;
    for (let j = i + 1; j < ordered.length; j += 1) {
      const next = ordered[j]!;
      if (next.t - ev.t > STALL_WINDOW_MS) break;

      if (
        next.type === 'nav' ||
        next.type === 'spa-route' ||
        next.type === 'tab-opened' ||
        next.type === 'tab-switch'
      ) {
        if (
          next.type === 'tab-opened' ||
          next.type === 'tab-switch' ||
          (next.tabId ?? -1) === tabKey
        ) {
          advanced = true;
          break;
        }
      }

      if (next.type === 'screenshot' && (next.tabId ?? -1) === tabKey) {
        const delta = shotDeltaById.get(next.id);
        const priorDom = priorShot?.payload.domSnapshot;
        const nextDom = next.payload.domSnapshot;
        const modalChanged =
          priorDom !== undefined &&
          nextDom !== undefined &&
          (priorDom.activeModal?.heading !== nextDom.activeModal?.heading ||
            priorDom.url !== nextDom.url);

        // If the page stayed on the exact same URL and modal heading while
        // surfacing new validation alerts, the interaction stalled on validation
        // even when rendering the alert banner shifted > dedupThreshold pixels.
        const stalledOnValidationAlert =
          priorDom !== undefined &&
          nextDom !== undefined &&
          !modalChanged &&
          nextDom.alerts.length > priorDom.alerts.length;

        if (
          !stalledOnValidationAlert &&
          (priorShot === undefined ||
            (typeof delta === 'number' && delta > dedupThreshold) ||
            modalChanged)
        ) {
          advanced = true;
          break;
        }
      }
    }

    if (!advanced) {
      stalledEventIds.add(ev.id);
    }
  }

  const emittedStallIds = new Set<string>();

  for (let i = 0; i < ordered.length; i += 1) {
    const e = ordered[i]!;
    const tabKey = e.tabId ?? -1;

    const act = toActionContext(e);
    if (act) {
      pendingActions.push(act);
      if (pendingActions.length > MAX_PRECEDING_ACTIONS) {
        pendingActions = pendingActions.slice(-MAX_PRECEDING_ACTIONS);
      }
    }

    if (e.type === 'nav' || e.type === 'spa-route') {
      sawNavSinceLastKeyframe = true;
    }

    const anomaly = toAnomalySummary(e);
    if (anomaly) {
      pendingAnomalies.push(anomaly);
    }

    if (e.type === 'marker') {
      pendingMarkers.push(e.payload.name);
    } else if (e.type === 'annotation') {
      const labels = e.payload.shapes
        .map((s) => s.text?.trim())
        .filter((t): t is string => Boolean(t));
      pendingMarkers.push(
        labels.length > 0 ? `annotation: ${labels.join('; ')}` : 'annotation',
      );
    }

    if (e.type === 'screenshot') {
      const reasons: KeyframeReason[] = [];
      const isFirstOnTab = !activeFrameByTab.has(tabKey);
      if (isFirstOnTab) addReason(reasons, 'initial');
      if (e.payload.trigger === 'nav' || sawNavSinceLastKeyframe) {
        addReason(reasons, 'navigation');
      }

      // Check whether any pending action on this screenshot was stalled.
      for (const pa of pendingActions) {
        if (stalledEventIds.has(pa.eventId) && !emittedStallIds.has(pa.eventId)) {
          addReason(reasons, 'stalled-action');
          emittedStallIds.add(pa.eventId);
        }
      }

      if (
        e.payload.trigger === 'error' ||
        pendingAnomalies.length > 0 ||
        (e.payload.domSnapshot?.alerts.length ?? 0) > 0
      ) {
        addReason(reasons, 'error');
      }
      if (e.payload.trigger === 'annotation' || e.payload.hasAnnotations) {
        addReason(reasons, 'annotation');
      }
      if (pendingMarkers.length > 0) {
        addReason(reasons, 'marker');
      }
      if (reasons.length === 0) {
        addReason(reasons, 'state-change');
      }

      const delta = shotDeltaById.get(e.id);
      const shotPath = pathById?.get(e.payload.assetId);

      rawEntries.push({
        t: e.t,
        mmss: mmss(e.t),
        ...(typeof e.tabId === 'number' ? { tabId: e.tabId } : {}),
        reasons,
        assetId: e.payload.assetId,
        ...(shotPath ? { screenshotPath: shotPath } : {}),
        width: e.payload.width,
        height: e.payload.height,
        ...(e.payload.ahash ? { ahash: e.payload.ahash } : {}),
        ...(typeof delta === 'number' ? { visualDeltaBits: delta } : {}),
        precedingActions: pendingActions,
        anomalies: pendingAnomalies,
        markers: pendingMarkers,
        ...(e.payload.domSnapshot ? { domSnapshot: e.payload.domSnapshot } : {}),
      });

      activeFrameByTab.set(tabKey, {
        assetId: e.payload.assetId,
        width: e.payload.width,
        height: e.payload.height,
        ...(e.payload.ahash ? { ahash: e.payload.ahash } : {}),
        ...(e.payload.domSnapshot ? { domSnapshot: e.payload.domSnapshot } : {}),
        shotEvent: e,
      });

      pendingActions = [];
      pendingAnomalies = [];
      pendingMarkers = [];
      sawNavSinceLastKeyframe = false;
      continue;
    }

    // If this action stalled AND no subsequent screenshot within STALL_WINDOW_MS
    // will absorb it, emit a surgical `stalled-action` keyframe reusing the
    // active screenshot asset + any post-click `suppressedCaptures` DOM snapshot.
    if (stalledEventIds.has(e.id) && !emittedStallIds.has(e.id)) {
      let absorbedByUpcomingShot = false;
      for (let j = i + 1; j < ordered.length; j += 1) {
        const next = ordered[j]!;
        if (next.t - e.t > STALL_WINDOW_MS) break;
        if (next.type === 'screenshot' && (next.tabId ?? -1) === tabKey) {
          absorbedByUpcomingShot = true;
          break;
        }
      }

      if (!absorbedByUpcomingShot) {
        emittedStallIds.add(e.id);
        const active = activeFrameByTab.get(tabKey);
        const suppressed = active?.shotEvent.payload.suppressedCaptures?.find(
          (sc) => sc.t >= e.t && sc.t <= e.t + STALL_WINDOW_MS,
        );
        const domSnapshot = suppressed?.domSnapshot ?? active?.domSnapshot;
        const reasons: KeyframeReason[] = ['stalled-action'];
        if (pendingAnomalies.length > 0 || (domSnapshot?.alerts.length ?? 0) > 0) {
          addReason(reasons, 'error');
        }
        if (pendingMarkers.length > 0) {
          addReason(reasons, 'marker');
        }

        const shotPath = active ? pathById?.get(active.assetId) : undefined;
        rawEntries.push({
          t: suppressed?.t ?? e.t,
          mmss: mmss(suppressed?.t ?? e.t),
          ...(typeof e.tabId === 'number' ? { tabId: e.tabId } : {}),
          reasons,
          ...(active
            ? {
                assetId: active.assetId,
                ...(shotPath ? { screenshotPath: shotPath } : {}),
                width: active.width,
                height: active.height,
              }
            : {}),
          ...(suppressed?.ahash
            ? { ahash: suppressed.ahash }
            : active?.ahash
              ? { ahash: active.ahash }
              : {}),
          visualDeltaBits: suppressed?.visualDeltaBits ?? 0,
          precedingActions: pendingActions,
          anomalies: pendingAnomalies,
          markers: pendingMarkers,
          ...(domSnapshot ? { domSnapshot } : {}),
        });

        if (active && suppressed?.domSnapshot) {
          active.domSnapshot = suppressed.domSnapshot;
        }

        pendingActions = [];
        pendingAnomalies = [];
        pendingMarkers = [];
        sawNavSinceLastKeyframe = false;
      }
    }
  }

  // Flush any trailing errors, markers, or annotations that occurred after the
  // final screenshot so explicit failure signals are never lost.
  if (pendingAnomalies.length > 0 || pendingMarkers.length > 0) {
    const lastEvent = ordered[ordered.length - 1];
    const lastTab = lastEvent?.tabId ?? -1;
    const active =
      activeFrameByTab.get(lastTab) ??
      Array.from(activeFrameByTab.values()).pop();
    const reasons: KeyframeReason[] = [];
    if (pendingAnomalies.length > 0) addReason(reasons, 'error');
    if (pendingMarkers.length > 0) addReason(reasons, 'marker');
    const t = lastEvent?.t ?? 0;
    const shotPath = active ? pathById?.get(active.assetId) : undefined;

    rawEntries.push({
      t,
      mmss: mmss(t),
      ...(typeof lastEvent?.tabId === 'number' ? { tabId: lastEvent.tabId } : {}),
      reasons,
      ...(active
        ? {
            assetId: active.assetId,
            ...(shotPath ? { screenshotPath: shotPath } : {}),
            width: active.width,
            height: active.height,
            ...(active.ahash ? { ahash: active.ahash } : {}),
            ...(active.domSnapshot ? { domSnapshot: active.domSnapshot } : {}),
          }
        : {}),
      precedingActions: pendingActions,
      anomalies: pendingAnomalies,
      markers: pendingMarkers,
    });
  }

  let filtered = rawEntries;
  if (options?.onlyProblems) {
    const problems = rawEntries.filter(
      (k) =>
        k.reasons.includes('stalled-action') ||
        k.reasons.includes('error') ||
        k.reasons.includes('marker') ||
        k.reasons.includes('annotation') ||
        k.anomalies.length > 0 ||
        (k.domSnapshot?.alerts.length ?? 0) > 0,
    );
    // Keep at least the final keyframe if no explicit problem keyframe matched.
    filtered =
      problems.length > 0
        ? problems
        : rawEntries.length > 0
          ? [rawEntries[rawEntries.length - 1]!]
          : [];
  }

  if (
    typeof options?.maxKeyframes === 'number' &&
    options.maxKeyframes > 0 &&
    filtered.length > options.maxKeyframes
  ) {
    filtered = filtered.slice(-options.maxKeyframes);
  }

  const keyframes: KeyframeEntry[] = filtered.map((entry, idx) => ({
    index: idx,
    ...entry,
  }));

  const lastT = ordered.length > 0 ? ordered[ordered.length - 1]!.t : 0;
  const durationMs =
    typeof session.endedAt === 'number' && session.endedAt >= session.startedAt
      ? session.endedAt - session.startedAt
      : lastT;

  const stalledActionCount = keyframes.filter((k) =>
    k.reasons.includes('stalled-action'),
  ).length;
  const errorKeyframeCount = keyframes.filter(
    (k) => k.reasons.includes('error') || k.anomalies.length > 0,
  ).length;

  return {
    schemaVersion: 1,
    sessionId: session.id,
    sessionName: session.name,
    initialUrl: session.initialUrl,
    durationMs,
    totalEvents: ordered.length,
    totalKeyframes: keyframes.length,
    stalledActionCount,
    errorKeyframeCount,
    keyframes,
  };
}

/**
 * Compile a `KeyframeIndex`, optionally embedding `data:image/jpeg;base64,...`
 * strings from `assets` when `options.includeDataUrls` is enabled.
 */
export async function buildKeyframeIndex(
  input: BuildKeyframeIndexInput,
): Promise<KeyframeIndex> {
  const index = compileKeyframeIndex(input);

  if (input.options?.includeDataUrls && input.assets && input.assets.length > 0) {
    const assetById = new Map(input.assets.map((a) => [a.id, a]));
    const dataUrlCache = new Map<string, string>();

    for (const kf of index.keyframes) {
      if (!kf.assetId) continue;
      let dataUrl = dataUrlCache.get(kf.assetId);
      if (!dataUrl) {
        const asset = assetById.get(kf.assetId);
        if (asset) {
          dataUrl = await blobToDataUrl(asset.blob, asset.mime);
          dataUrlCache.set(kf.assetId, dataUrl);
        }
      }
      if (dataUrl) {
        kf.dataUrl = dataUrl;
      }
    }
  }

  return index;
}
