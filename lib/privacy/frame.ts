// Protected screenshots of a tab, taken in the service worker.
// The picture comes from the tab's debugger when the caller has one attached
// (no rate limit), else from chrome.tabs.captureVisibleTab, which shows whatever
// tab is visible in the window. Either is only used while the requested tab is
// the visible one, before and after the picture. Private areas are covered by
// maskedFrame before the data leaves this module. There is intentionally no
// path that returns an unmasked picture.
import { maskedFrame, opaqueFrame } from './compose';
import { RegionHistory, type RegionReport } from './mask-plan';

/** `refused`: the page answered, but cannot tell where its private areas are. `took`: how long it measured, in ms. */
export type RegionAnswer = { report?: RegionReport; notes?: RegionReport[]; refused?: boolean; took?: number };

/**
 * Asks the page for its private regions; undefined when it does not answer in time.
 * `since`: also for those it noted by itself, from this time on.
 * `quick`: see `collectRegions`.
 */
export async function askRegions(
  tabId: number,
  timeoutMs = 1000,
  { since, quick }: { since?: number; quick?: boolean } = {},
): Promise<RegionAnswer | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      chrome.tabs.sendMessage(tabId, { kind: 'privacy/regions', since, quick }, { frameId: 0 }) as Promise<RegionAnswer>,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** The page's private regions, or undefined when it cannot tell. */
export async function regionsFor(tabId: number): Promise<RegionReport | undefined> {
  return (await askRegions(tabId))?.report;
}

/** Page that manual masks were drawn on, if any. */
export async function expectedDocumentKey(tabId: number): Promise<string | undefined> {
  const key = 'privacy-document-' + tabId;
  return (await chrome.storage.session.get(key))[key] as string | undefined;
}

/** A tab can still be active after being dragged out of the window we intend to capture. */
export async function isVisibleTab(tabId: number, expectedWindowId?: number): Promise<boolean> {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active || (expectedWindowId !== undefined && tab.windowId !== expectedWindowId)) return false;
    const window = await chrome.windows.get(tab.windowId);
    return window.state !== 'minimized';
  } catch {
    return false;
  }
}

/** Chrome rejects more than two captureVisibleTab calls per second. */
const VISIBLE_TAB_INTERVAL_MS = 500;

// Every captureVisibleTab caller (replay, screenshots, manual video) takes turns. A turn waits for its
// slot first and only then measures, captures and measures again, so the
// page has as little time as possible to move between the two measurements.
let gate: Promise<unknown> = Promise.resolve();
let lastShot = Number.NEGATIVE_INFINITY;
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = gate.then(async () => {
    const wait = lastShot + VISIBLE_TAB_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    return work();
  });
  gate = run.catch(() => {});
  return run;
}

async function screenshot(tabId: number, windowId: number): Promise<ImageBitmap | undefined> {
  if (!(await isVisibleTab(tabId, windowId))) return undefined;
  lastShot = Date.now();
  try {
    const url = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 92 });
    return await createImageBitmap(await (await fetch(url)).blob());
  } catch {
    return undefined;
  }
}

/** Base64 JPEG of the tab's viewport from its attached debugger, or undefined. */
export type DebuggerShot = (tabId: number) => Promise<string | undefined>;

async function debuggerScreenshot(tabId: number, shot: DebuggerShot): Promise<ImageBitmap | undefined> {
  if (!(await isVisibleTab(tabId))) return undefined;
  try {
    const data = await shot(tabId);
    if (!data) return undefined;
    return await createImageBitmap(await (await fetch('data:image/jpeg;base64,' + data)).blob());
  } catch {
    return undefined;
  }
}

const histories = new Map<number, RegionHistory>();
/** Forget a closed tab's region reports. */
export function forgetTab(tabId: number): void {
  histories.delete(tabId);
}

/**
 * A masked screenshot of the tab, or an opaque frame with the reason.
 * `retries`: extra attempts when the page was changing (a single screenshot
 * should usually succeed; a replay just takes the next frame instead).
 * `shot`: the tab's debugger, which can take pictures as fast as the page
 * draws. Without it, or when it fails, Chrome's 2-per-second screenshot is used.
 */
export async function protectedFrame(
  tabId: number,
  quality: number,
  { retries = 2, shot }: { retries?: number; shot?: DebuggerShot } = {},
): Promise<{ data: string; reason?: string }> {
  let windowId: number;
  try {
    windowId = (await chrome.tabs.get(tabId)).windowId;
  } catch {
    return { data: await opaqueFrame(), reason: 'Recorded tab closed' };
  }
  let history = histories.get(tabId);
  if (!history) histories.set(tabId, (history = new RegionHistory()));
  const masked = (picture: () => Promise<ImageBitmap | undefined>) =>
    maskedFrame({
      quality,
      history,
      regions: () => regionsFor(tabId),
      expectedDocumentKey: () => expectedDocumentKey(tabId),
      picture,
      stillValid: () => isVisibleTab(tabId, windowId),
    });
  const attempt = async () => {
    if (shot) {
      let failed = false;
      const result = await masked(async () => {
        const picture = await debuggerScreenshot(tabId, shot);
        failed = !picture;
        return picture;
      });
      if (!failed) return result;
    }
    return inTurn(() => masked(() => screenshot(tabId, windowId)));
  };
  let result = await attempt();
  // A resize or scroll during the picture (for example Chrome showing its
  // "being debugged" bar) is usually over within a second.
  for (let retry = 0; retry < retries && !result.masked && (await isVisibleTab(tabId, windowId)); retry++) result = await attempt();
  return { data: result.data, reason: result.reason };
}
