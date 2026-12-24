/**
 * Saves an Instant Replay in the installed Google Chrome. Chrome 159 crashed
 * the whole browser on save, while Playwright's Chromium did not.
 */
import { test, expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import { CHROME, Chrome, loadExtension, REFUSE_LIVE_PICTURES } from './real-chrome';

test.skip(!existsSync(CHROME), 'Google Chrome is not installed');

for (const mode of ['stream', 'screenshot']) {
  test(`saving a replay twice keeps all real Chrome windows and tabs open in ${mode} mode`, async ({ baseURL }) => {
    test.setTimeout(90_000);
    const chrome = new Chrome();
    try {
      const { worker, request, openTab, storedVideo } = await loadExtension(chrome);
      if (mode === 'screenshot') await chrome.evaluate(worker, REFUSE_LIVE_PICTURES);
      const tabId = await openTab(baseURL + '/');
      await chrome.evaluate(worker, "chrome.windows.create({url:['about:blank','about:blank'],focused:false}).then(w => w.id)");
      await chrome.evaluate(worker, `chrome.tabs.get(${tabId}).then(t => chrome.windows.update(t.windowId, {focused:true})).then(w => w.id)`);
      const tabs = () => chrome.evaluate<{ windowId: number; id: number; url: string }[]>(worker,
        'chrome.tabs.query({}).then(tabs => tabs.map(({windowId, id, url}) => ({windowId, id, url})))');
      await expect.poll(async () => (await tabs()).every(tab => !!tab.url)).toBe(true);
      const original = await tabs();
      expect(new Set(original.map(tab => tab.windowId)).size).toBeGreaterThanOrEqual(2);
      expect(await request({ kind: 'replay/start', tabId })).toMatchObject({ ok: true });
      expect(await request({ kind: 'replay/state' })).toMatchObject({ captureMode: mode });
      for (let save = 1; save <= 2; save++) {
        await new Promise(resolve => setTimeout(resolve, 5000));
        const saved = await request<{ ok: boolean; session: { id: string; assetBytes: number } }>({ kind: 'replay/save' });
        expect(saved.ok, `save ${save}`).toBe(true);
        const stored = Buffer.from(await storedVideo(saved.session.id), 'base64').length;
        expect(stored, `stored video ${save}`).toBe(saved.session.assetBytes);
        expect(stored).toBeGreaterThan(1000);
        const url = await chrome.evaluate<string>(worker, `chrome.runtime.getURL('report.html?session=${saved.session.id}')`);
        await openTab(url);
        const report = await chrome.attach(t => t.type === 'page' && t.url === url);
        await expect.poll(() => chrome.evaluate(report, "document.querySelector('video')?.readyState ?? 0")).toBeGreaterThan(0);
        expect(await tabs()).toEqual(expect.arrayContaining(original));
        await chrome.evaluate(worker, `chrome.tabs.update(${tabId}, {active:true}).then(t => t.id)`);
      }
      // Chrome previously crashed several seconds after a save.
      await new Promise(resolve => setTimeout(resolve, 8000));
      expect(chrome.exited, 'Chrome must still be running').toBeUndefined();
      expect(await request({ kind: 'replay/stop' })).toMatchObject({ ok: true });
      expect(await tabs()).toEqual(expect.arrayContaining(original));
      await chrome.send('Browser.getVersion');
    } finally {
      await chrome.close();
    }
  });
}
