import { readFile } from 'node:fs/promises';
import { unzipSync } from 'fflate';
import { test, expect, extUrl, dispatch, tabIdForUrl } from './support';

test('a resumed clip plays and downloads the same clip-relative captions', async ({
  context, background, extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const { session } = await dispatch<{ session: { id: string } }>(background, {
    kind: 'session/start', tabId,
  });
  const sessionId = session.id;

  // Tab capture needs a user gesture. Store two seconds of synthetic silent
  // VP8 footage where the offscreen recorder would, then use the real handlers.
  const clip = await readFile(new URL('./fixtures/silent.webm', import.meta.url));
  await background.evaluate(async ({ sessionId, bytes }) => {
    const blob = new Blob([Uint8Array.from(bytes)], { type: 'video/webm' });
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('session-recorder');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction('assets', 'readwrite');
        tx.oncomplete = () => { open.result.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
        tx.objectStore('assets').put({
          id: 'clip', sessionId, kind: 'video', mime: blob.type, size: blob.size, blob,
        });
      };
    });
  }, { sessionId, bytes: Array.from(clip) });
  await dispatch(background, {
    kind: 'video/segment', sessionId, tStart: 15_000, tEnd: 17_000, assetId: 'clip', size: clip.length,
  });
  for (const [tStart, tEnd, text] of [
    [500, 1000, 'Before this clip'],
    [15_500, 16_800, 'Scroll back & compare <before>'],
  ] as const) {
    await dispatch(background, {
      kind: 'transcript/final', sessionId, tStart, tEnd, text, provider: 'deepgram',
    });
  }
  await dispatch(background, { kind: 'session/stop' });

  const report = await context.newPage();
  await report.goto(extUrl(extensionId, `report.html?session=${sessionId}`));
  const player = report.locator('video');
  await expect(player).toBeVisible();
  const cueCount = () => player.evaluate((v: HTMLVideoElement) => v.textTracks[0]?.cues?.length);
  await expect.poll(cueCount).toBe(1);
  const cue = await player.evaluate((v: HTMLVideoElement) => {
    const track = v.textTracks[0]!;
    const first = track.cues![0] as VTTCue;
    return { start: first.startTime, end: first.endTime, mode: track.mode };
  });
  expect(cue).toEqual({ start: 0.5, end: 1.8, mode: 'showing' });
  // Seek the actual player so assertions don't depend on the test runner
  // observing a short cue before the next frame (or the end of the video).
  await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThan(0);
  const at = (time: number) => player.evaluate((v: HTMLVideoElement, t) => {
    return new Promise<string | null>((resolve, reject) => {
      v.onseeked = () => {
        const active = v.textTracks[0]!.activeCues?.[0] as VTTCue | undefined;
        resolve(active?.getCueAsHTML().textContent ?? null);
      };
      v.onerror = () => reject(new Error(v.error?.message));
      v.currentTime = t;
    });
  }, time);
  expect(await at(0.25)).toBeNull();
  expect(await at(1)).toBe('Scroll back & compare <before>');
  expect(await at(1.9)).toBeNull();

  const download = report.waitForEvent('download');
  await report.getByRole('link', { name: /Download captions/ }).click();
  const direct = await readFile(await (await download).path(), 'utf8');
  expect(direct).toBe('WEBVTT\n\n00:00:00.500 --> 00:00:01.800\nScroll back &amp; compare &lt;before&gt;\n\n');

  // Capture the ZIP at the downloads API boundary, as in record-export.spec.ts.
  await report.evaluate(() => {
    chrome.downloads.download = (async ({ url }: { url: string }) => {
      const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
      (window as any).__zip = Array.from(bytes);
      return 1;
    }) as typeof chrome.downloads.download;
  });
  await report.getByRole('button', { name: /Download .zip/ }).click();
  await report.waitForFunction(() => !!(window as any).__zip);
  const bytes = await report.evaluate(() => (window as any).__zip as number[]);
  const zip = unzipSync(Uint8Array.from(bytes));
  const video = Object.keys(zip).find((k) => k.endsWith('/video/001-0015.webm'))!;
  expect(zip[video]).toEqual(Uint8Array.from(clip));
  expect(new TextDecoder().decode(zip[video.replace(/\.webm$/, '.vtt')])).toBe(direct);

  await report.getByRole('button', { name: 'Compact', exact: true }).click();
  await expect(player).toHaveCount(0);
  await expect(report.getByRole('link', { name: /Download captions/ })).toHaveCount(0);
  await report.getByRole('button', { name: 'Full', exact: true }).click();
  await expect.poll(cueCount).toBe(1);
});
