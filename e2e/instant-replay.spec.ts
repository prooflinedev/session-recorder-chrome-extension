import { unzipSync } from 'fflate';
import { REFUSE_LIVE_PICTURES } from './real-chrome';
import { test, expect, dispatch, extUrl, tabIdForUrl } from './support';

test('the side panel shows screenshot mode only while Chrome refuses live pictures', async ({ background, context, extensionId }) => {
  const page = await context.newPage();
  await page.goto('http://localhost:5319/');
  const tabId = await tabIdForUrl(background, page.url());
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  const replay = panel.getByRole('region', { name: 'Instant Replay' });
  await expect(replay).toBeVisible();
  await expect(replay.getByRole('status')).toHaveCount(0);
  await page.bringToFront();
  await background.evaluate(REFUSE_LIVE_PICTURES);
  expect(await dispatch(background, { kind: 'replay/start', tabId })).toMatchObject({ ok: true });
  await panel.bringToFront();
  await expect(replay.getByRole('status')).toContainText('Screenshot mode');
  await panel.reload();
  await expect(replay.getByRole('status')).toContainText('up to 12 fps');
  await background.evaluate('__allowLivePictures()');
  await expect(replay.getByRole('status')).toContainText('Smooth video');
  await replay.getByRole('button', { name: 'Stop Instant Replay' }).click();
  await expect(replay.getByRole('status')).toHaveCount(0);
});

test('the mode survives reopening the panel and switching keeps events from before and after a feed outage', async ({ background, context, extensionId }) => {
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, page.url());
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  const replay = panel.getByRole('region', { name: 'Instant Replay' });
  const select = replay.getByRole('combobox', { name: 'Capture mode' });
  await select.selectOption('stream');
  await expect(select).toHaveValue('stream');
  await panel.reload();
  await expect(select).toHaveValue('stream');
  await page.bringToFront();
  expect(await dispatch(background, { kind: 'replay/start', tabId })).toMatchObject({ ok: true });
  await expect(replay.getByRole('status')).toContainText('Smooth video');
  await page.evaluate(() => console.log('before-switch'));
  await background.evaluate(REFUSE_LIVE_PICTURES);
  await expect(replay.getByRole('status')).toContainText('Retrying');
  await select.selectOption('screenshot');
  await expect(replay.getByRole('status')).toContainText('Screenshot mode');
  await page.evaluate(() => console.log('after-switch'));
  await background.evaluate('__allowLivePictures()');
  await select.selectOption('auto');
  await expect(replay.getByRole('status')).toContainText('Smooth video');
  const saved = await dispatch<{ ok: boolean; session: { id: string } }>(background, { kind: 'replay/save' });
  expect(saved.ok).toBe(true);
  const events = JSON.stringify(await dispatch(background, { kind: 'events/get', sessionId: saved.session.id }));
  expect(events).toContain('before-switch');
  expect(events).toContain('after-switch');
  expect(events).toContain('Smooth video unavailable');
  await dispatch(background, { kind: 'replay/stop' });
});

test('live pictures that Chrome starts late do not outlive the replay', async ({ background, context }) => {
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, page.url());
  // Chrome refuses at first. When it is asked again, it answers only after replay was stopped.
  await background.evaluate(REFUSE_LIVE_PICTURES);
  expect(await dispatch(background, { kind: 'replay/start', tabId })).toMatchObject({ ok: true });
  await background.evaluate(() => {
    const worker = globalThis as typeof globalThis & { __allowLivePictures: () => void; asked?: boolean };
    worker.__allowLivePictures();
    const send = chrome.debugger.sendCommand.bind(chrome.debugger) as (...args: unknown[]) => void;
    Object.assign(chrome.debugger, { sendCommand: (target: unknown, method: string, ...rest: unknown[]) => {
      if (method !== 'Page.startScreencast') return send(target, method, ...rest);
      worker.asked = true;
      setTimeout(() => send(target, method, ...rest), 1000);
    } });
  });
  await expect.poll(() => background.evaluate(() => (globalThis as { asked?: boolean }).asked)).toBe(true);
  expect(await dispatch(background, { kind: 'replay/stop' })).toMatchObject({ ok: true });
  await page.waitForTimeout(1500);
  expect(await dispatch(background, { kind: 'replay/state' })).toMatchObject({ active: false, videoOn: false });
  // Nothing is left behind: no recorder page, and no debugger on the tab.
  expect(await background.evaluate(async (id) => ({
    recorders: (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType] })).length,
    attached: await chrome.debugger.sendCommand({ tabId: id }, 'Page.enable').then(() => true, () => false),
  }), tabId)).toEqual({ recorders: 0, attached: false });
});

test('saves replay as a normal session and clears capture on stop', async ({ background, context }) => {
  const page = await context.newPage();
  await page.goto('http://localhost:5319/');
  const tabId = await tabIdForUrl(background, page.url());
  const beforeStart = Date.now() - 1000;
  const started = await dispatch<{ok:boolean;error?:string}>(background, {kind:'replay/start',tabId});
  expect(started, started.error).toMatchObject({ok:true});
  await background.evaluate(async (id) => {
    await chrome.scripting.executeScript({ target:{tabId:id}, func:() => {
      console.error('replay-demo-error');
      document.body.click();
      void fetch('/replay-probe?token=private-test-value');
    }});
  },tabId);
  await expect.poll(async () => {
    const result = await dispatch<{ok:boolean;session?:{id:string}}>(background,{kind:'replay/save'});
    if (!result.session) return [];
    const data = await dispatch<{events:Array<{type:string}>}>(background,{kind:'events/get',sessionId:result.session.id});
    return data.events.map(e=>e.type);
  }).toContain('net-request');
  const saved = await dispatch<{ok:boolean;session:{id:string;status:string}}>(background,{kind:'replay/save'});
  expect(saved.session.status).toBe('stopped');
  // By now a keyframe exists, but a save ending before it may never use it.
  const early = await background.evaluate(end => chrome.runtime.sendMessage({
    __sr_offscreen__: true, kind: 'replayvideo/save', start: end - 120_000, end,
  }), beforeStart);
  expect(early).toMatchObject({ error: expect.stringContaining('No replay frame') });
  expect(early).not.toHaveProperty('url');
  const data = await dispatch<{events:Array<{type:string}>}>(background,{kind:'events/get',sessionId:saved.session.id});
  expect(JSON.stringify(data)).not.toContain('private-test-value');
  expect(data.events.some(e => e.type === 'error' || e.type === 'console')).toBe(true);
  expect(data.events.some(e => e.type === 'click')).toBe(true);
  await dispatch(background,{kind:'replay/stop'});
  expect(await dispatch(background,{kind:'replay/state'})).toMatchObject({active:false});
  expect(await dispatch(background,{kind:'replay/save'})).toMatchObject({ok:false});
});

test('hides API keys in replay ZIP requests while keeping other parameters', async ({ background, context, extensionId }) => {
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, page.url());
  expect(await dispatch(background, { kind: 'replay/start', tabId })).toMatchObject({ ok: true });
  await page.evaluate(async () => {
    const response = await fetch('/?key=synthetic-replay-value&page=visible-probe');
    await response.text();
  });
  const saved = await dispatch<{ ok: boolean; session: { id: string } }>(background, { kind: 'replay/save' });
  expect(saved.ok).toBe(true);
  await dispatch(background, { kind: 'replay/stop' });

  const report = await context.newPage();
  await report.goto(extUrl(extensionId, 'report.html?session=' + saved.session.id));
  await report.evaluate(() => {
    chrome.downloads.download = async options => {
      const data = await (await fetch(options.url)).arrayBuffer();
      document.body.dataset.zip = JSON.stringify(Array.from(new Uint8Array(data)));
      return 1;
    };
  });
  for (const level of ['Standard', 'Full']) {
    await report.getByRole('button', { name: level, exact: true }).click();
    await report.evaluate(() => { delete document.body.dataset.zip; });
    await report.locator('#download').click();
    await report.waitForFunction(() => !!document.body.dataset.zip);
    const zip = unzipSync(Uint8Array.from(await report.evaluate(() => JSON.parse(document.body.dataset.zip!))));
    for (const file of ['network.har', 'session.json', 'report.md']) {
      const path = Object.keys(zip).find(name => name.endsWith('/' + file));
      expect(path, file).toBeTruthy();
      const text = new TextDecoder().decode(zip[path!]!);
      expect.soft(text.includes('visible-probe'), `${level} ${file} contains the request`).toBe(true);
      expect.soft(text.includes('synthetic-replay-value'), `${level} ${file} hides the key`).toBe(false);
    }
  }
});

test('clears unsaved replay when its tab closes and rejects simultaneous recording', async ({ background, context }) => {
  const page = await context.newPage();
  await page.goto('http://localhost:5319/');
  const tabId = await tabIdForUrl(background, page.url());
  expect(await dispatch(background,{kind:'replay/start',tabId})).toMatchObject({ok:true});
  expect(await dispatch(background,{kind:'session/start',tabId})).toMatchObject({ok:false});
  expect(await dispatch(background,{kind:'session/list'})).toMatchObject({sessions:[]});
  await background.evaluate(async id => { await chrome.tabs.remove(id); },tabId);
  await expect.poll(() => dispatch(background,{kind:'replay/state'})).toMatchObject({active:false});
  expect(await dispatch(background,{kind:'replay/save'})).toMatchObject({ok:false});
  expect(await dispatch(background,{kind:'session/list'})).toMatchObject({sessions:[]});
});

test('keeps capturing interactions after same-tab navigation', async ({ background, context }) => {
  const page = await context.newPage();
  await page.goto('http://localhost:5319/');
  const tabId = await tabIdForUrl(background, page.url());
  expect(await dispatch(background,{kind:'replay/start',tabId})).toMatchObject({ok:true});
  await page.goto('http://127.0.0.1:5319/?next-site&token=private-navigation-value');
  await background.evaluate(async id => { await chrome.scripting.executeScript({target:{tabId:id},func:()=>document.body.click()}); },tabId);
  const saved = await dispatch<{ok:boolean;error?:string;session:{id:string;tabs:{url:string}[]}}>(background,{kind:'replay/save'});
  expect(saved.ok, saved.error).toBe(true);
  expect(saved.session.tabs.at(-1)?.url).toContain('127.0.0.1:5319');
  expect(JSON.stringify(saved.session)).not.toContain('private-navigation-value');
  const data = await dispatch<{events:Array<{type:string}>}>(background,{kind:'events/get',sessionId:saved.session.id});
  expect(data.events.some(e=>e.type==='click')).toBe(true);
  await dispatch(background,{kind:'replay/stop'});
});
