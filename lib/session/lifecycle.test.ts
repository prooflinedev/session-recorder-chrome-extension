import { afterEach, describe, expect, it, vi } from 'vitest';

import { runBackground } from '@/lib/fixtures/pretend-chrome';
import type { CaptureSettings } from '@/lib/session/types';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A running recording of tab 1. */
async function recording(settings?: Partial<CaptureSettings>) {
  const world = await runBackground();
  await world.send({ kind: 'session/start', tabId: 1, settings });
  return world;
}

type World = Awaited<ReturnType<typeof recording>>;

const sendRequest = ({ cdp }: World, id: string) =>
  cdp(1, 'Network.requestWillBeSent', {
    requestId: id,
    type: 'Fetch',
    request: { method: 'POST', url: `https://app.example/${id}`, headers: {} },
  });
const finishRequest = ({ cdp }: World, id: string) =>
  cdp(1, 'Network.loadingFinished', { requestId: id });
const openSocket = ({ cdp }: World) =>
  cdp(1, 'Network.webSocketCreated', { requestId: 'chat', url: 'wss://chat.example/' });
const socketMessage = ({ cdp }: World, text: string) =>
  cdp(1, 'Network.webSocketFrameReceived', {
    requestId: 'chat',
    response: { opcode: 1, payloadData: text },
  });
const log = ({ cdp }: World, text: string) =>
  cdp(1, 'Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: text }] });

const paths = ({ stored }: World) =>
  stored('net-request').map((e) => new URL(e.payload.url).pathname.slice(1));
const socketTexts = ({ stored }: World) =>
  stored('net-request').map((e) => e.payload.wsFrames?.map((frame) => frame.text));

it('records every tab again after a pause, also a page that loaded during it', async () => {
  const world = await recording();
  world.chrome.tabs.onCreated.fire({ id: 2, openerTabId: 1 });
  await vi.waitFor(() => expect(world.attached).toContain(2));
  await world.send({ kind: 'session/pause' });
  world.sendMessage.mockClear();
  await world.send({ kind: 'session/resume' });
  for (const tabId of [1, 2]) {
    expect(world.sendMessage).toHaveBeenCalledWith(
      tabId,
      expect.objectContaining({ kind: 'content/setActive', active: true, hoverDwellMs: 700 }),
    );
  }
});

it('keeps a request that has no answer when the recording stops', async () => {
  const world = await recording();
  sendRequest(world, 'save');
  await world.send({ kind: 'session/stop' });
  expect(world.stored('net-request').map((e) => e.payload)).toMatchObject([
    { url: 'https://app.example/save', unfinished: true },
  ]);
});

it('keeps requests with large answers that are still being stored when the recording stops', async () => {
  const world = await recording();
  const write = world.write.getMockImplementation()!;
  world.write.mockImplementation(async (store, value) => {
    if (store === 'assets') await new Promise((resolve) => setTimeout(resolve, 60));
    await write(store, value);
  });
  world.sendCommand.mockImplementation((_tab, method, _params, done) =>
    done(method === 'Network.getResponseBody' ? { body: 'x'.repeat(300 * 1024) } : {}));
  for (const id of ['app', 'data']) {
    sendRequest(world, id);
    world.cdp(1, 'Network.responseReceived', { requestId: id, response: { status: 200, headers: {}, mimeType: 'text/plain' } });
    finishRequest(world, id);
  }
  await world.send({ kind: 'session/stop' });
  expect(paths(world)).toEqual(['app', 'data']);
  expect(world.stored('net-request').map((e) => e.payload.responseBody?.assetId)).toEqual(world.assets().map((asset) => asset.id));
  expect((await world.send({ kind: 'session/getState' })).error).toBeUndefined();
});

it('takes no picture at the end for a failed request that is still open', async () => {
  const world = await recording({ screenshotPolicy: 'key-moments' });
  sendRequest(world, 'save');
  world.cdp(1, 'Network.responseReceived', { requestId: 'save', response: { status: 500 } });
  world.takePicture.mockClear();
  await world.send({ kind: 'session/stop' });
  expect(world.stored('net-request').map((e) => e.payload)).toMatchObject([
    { status: 500, unfinished: true },
  ]);
  expect(world.takePicture).not.toHaveBeenCalled();
});

it('keeps the last console messages when the recording is paused or stopped', async () => {
  const world = await recording();
  vi.useFakeTimers();
  log(world, 'before the pause');
  await world.send({ kind: 'session/pause' });
  await vi.advanceTimersByTimeAsync(1000);
  await world.send({ kind: 'session/resume' });
  log(world, 'before the end');
  await world.send({ kind: 'session/stop' });
  expect(world.stored('console').map((e) => e.payload.text)).toEqual([
    'before the pause',
    'before the end',
  ]);
});

it('starts only one of two recordings that are started at once', async () => {
  const world = await runBackground();
  const start = (tabId: number) => world.send({ kind: 'session/start', tabId });
  expect(await Promise.all([start(1), start(2)])).toMatchObject([
    { ok: true },
    { ok: false, error: 'Stop the current capture before starting a recording.' },
  ]);
  await world.send({ kind: 'session/stop' });
  expect(world.sessions()).toMatchObject([{ status: 'stopped' }]);
  expect(world.attached.size).toBe(0);
});

describe('after Chrome started the worker again', () => {
  // Chrome often starts it only for the message.
  it('stops the recording that was running', async () => {
    const world = await recording();
    await world.restart();
    expect(await world.send({ kind: 'session/stop' })).toEqual({ ok: true });
    expect(world.sessions()).toMatchObject([{ status: 'stopped' }]);
    await new Promise((resolve) => setTimeout(resolve));
    expect(await world.send({ kind: 'session/getState' })).toMatchObject({ recording: false });
    expect(world.attached.size).toBe(0);
  });

  it('tells the panel about it at once, and starts no second one', async () => {
    const world = await recording();
    await world.restart();
    expect(await world.send({ kind: 'session/start', tabId: 2 })).toMatchObject({ ok: false });
    await world.restart();
    expect(await world.send({ kind: 'session/getState' })).toMatchObject({ recording: true });
  });

  it('tells where a page went while nobody was listening', async () => {
    const world = await recording();
    Object.assign(await world.chrome.tabs.get(1), { url: 'https://app.example/next' });
    await world.restart();
    await vi.waitFor(() => expect(world.sessions()).toMatchObject([{ tabs: [{ url: 'https://app.example/next' }] }]));
    await world.send({ kind: 'session/stop' });
    expect(world.stored('nav').map((e) => e.payload.url)).toEqual(['https://app.example/next']);
  });

  it('keeps the click it was started for', async () => {
    const world = await recording();
    await world.restart();
    const descriptor = { tag: 'button', selector: '#save', text: 'Save' };
    await world.send({ kind: 'capture/event', event: { type: 'click', payload: { descriptor, modifiers: [], button: 0 } } }, 1);
    await world.send({ kind: 'session/stop' });
    expect(world.stored('click')).toHaveLength(1);
  });
});

it('opens one report when Stop is pressed twice', async () => {
  const world = await recording();
  sendRequest(world, 'save');
  await Promise.all([world.send({ kind: 'session/stop' }), world.send({ kind: 'session/stop' })]);
  expect(world.chrome.tabs.create).toHaveBeenCalledTimes(1);
});

describe('a recording that is stopped while something is starting', () => {
  describe.each([
    ['the recording itself', runBackground, ({ send }: World) => send({ kind: 'session/start', tabId: 1 })],
    [
      'a tab that was just opened',
      recording,
      ({ chrome }: World) => chrome.tabs.onCreated.fire({ id: 2, openerTabId: 1 }),
    ],
    ['the recorder after a restart', recording, ({ restart }: World) => restart()],
  ])('(%s)', (_what, open, begin) => {
    it('leaves no tab attached', async () => {
      const world = await open();
      let attachNow = () => {};
      world.attach.mockClear().mockImplementationOnce(({ tabId }, _version, done) => {
        attachNow = () => {
          world.attached.add(tabId);
          done();
        };
      });
      void begin(world);
      await vi.waitFor(() => expect(world.attach).toHaveBeenCalled());
      await world.send({ kind: 'session/stop' });
      attachNow();
      await new Promise((resolve) => setTimeout(resolve));
      expect(world.attached.size).toBe(0);
    });

    it('switches no page on', async () => {
      const world = await open();
      const { executeScript } = world.chrome.scripting;
      let injectNow = () => {};
      executeScript.mockClear().mockImplementationOnce(
        () => new Promise((resolve) => (injectNow = () => resolve([]))),
      );
      world.sendMessage.mockClear();
      void begin(world);
      await vi.waitFor(() => expect(executeScript).toHaveBeenCalled());
      await world.send({ kind: 'session/stop' });
      injectNow();
      await new Promise((resolve) => setTimeout(resolve));
      expect(world.sendMessage).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ active: true }),
      );
    });
  });

  it('stores no file that was read only after the end', async () => {
    const world = await recording();
    let read = () => {};
    vi.stubGlobal('fetch', () => new Promise((resolve) => (read = () => resolve(new Response('notes')))));
    const attached = world.send({ kind: 'file/attach', fileName: 'notes.txt', mime: 'text/plain', dataUrl: 'data:,notes' });
    await world.send({ kind: 'session/stop' });
    read();
    expect(await attached).toEqual({ ok: false, error: 'The recording has ended.' });
    expect(world.assets()).toEqual([]);
  });
});

describe('a recording that cannot be saved', () => {
  const full = new Error('Quota exceeded.');
  const state = ({ send }: World) => send({ kind: 'session/getState' });

  it('tells the person when its end is lost, and does not go on after a restart', async () => {
    const world = await recording();
    world.write.mockRejectedValue(full);
    expect(await world.send({ kind: 'session/stop' })).toEqual({ ok: true });
    expect(await state(world)).toMatchObject({
      recording: false,
      error: expect.stringMatching(/end of this recording could not be saved/),
    });
    world.write.mockReset();
    await world.restart();
    await vi.waitFor(() => expect(world.sessions()).toMatchObject([{ status: 'stopped', endedAt: expect.any(Number) }]));
    expect(await state(world)).toMatchObject({ recording: false });
    expect(await world.send({ kind: 'session/start', tabId: 1 })).toMatchObject({ ok: true });
  });

  it('tells the person when only its last events are lost', async () => {
    const world = await recording();
    const write = world.write.getMockImplementation()!;
    world.write.mockImplementation(async (store, value) => {
      if (store === 'events') throw full;
      await write(store, value);
    });
    sendRequest(world, 'save');
    await world.send({ kind: 'session/stop' });
    expect(world.sessions()).toMatchObject([{ status: 'stopped' }]);
    expect((await state(world)).error).toMatch(/end of this recording could not be saved/);
  });

  it('is saved with what a page sends while it is told to stop', async () => {
    const world = await recording();
    world.sendMessage.mockImplementation(async (_tabId, message) => {
      if (message.kind !== 'content/setActive' || message.active) return;
      await world.send({ kind: 'capture/event', event: { type: 'input', payload: { descriptor: { tag: 'input' }, value: 'red', redacted: false } } }, 1);
    });
    await world.send({ kind: 'session/stop' });
    expect(world.stored('input')).toHaveLength(1);
    expect((await state(world)).error).toBeUndefined();
  });

  it('is saved when only one try to save its end fails', async () => {
    const world = await recording();
    world.write.mockRejectedValueOnce(full);
    await world.send({ kind: 'session/stop' });
    expect(world.sessions()).toMatchObject([{ status: 'stopped' }]);
    expect((await state(world)).error).toBeUndefined();
  });

  it('does not block the next one when it cannot even start', async () => {
    const world = await runBackground();
    world.write.mockRejectedValueOnce(full);
    const start = () => world.send({ kind: 'session/start', tabId: 1 });
    expect(await start()).toEqual({ ok: false, error: 'Quota exceeded.' });
    expect(await start()).toMatchObject({ ok: true });
  });
});

describe('a recording of a page that is frozen', () => {
  /** What a frozen page is asked is never answered. */
  const never = () => new Promise<never>(() => {});

  it('stops within a few seconds, also with several tabs', async () => {
    const world = await recording();
    world.chrome.tabs.onCreated.fire({ id: 2, openerTabId: 1 });
    await vi.waitFor(() => expect(world.sendMessage).toHaveBeenCalledWith(2, expect.anything()));
    vi.useFakeTimers();
    world.sendMessage.mockImplementation(never);
    world.removeCSS.mockImplementation(never);
    world.sendCommand.mockImplementation(() => {});
    void world.send({ kind: 'session/stop' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(world.sessions()).toMatchObject([{ status: 'stopped' }]);
    expect(world.attached.size).toBe(0);
  });

  it('does not hold up the recorder page, which could not stop then', async () => {
    const world = await recording();
    vi.useFakeTimers();
    const openFeed = async () => {
      const answer = vi.fn();
      const sender = { url: world.chrome.runtime.getURL('offscreen.html') };
      world.chrome.runtime.onMessage.fire({ kind: 'feed/open', tabId: 1 }, sender, answer);
      await vi.advanceTimersByTimeAsync(2000);
      return answer.mock.calls;
    };
    world.sendCommand.mockImplementation(() => {});
    expect(await openFeed()).toEqual([[{ ok: false }]]);
    expect(await openFeed()).toEqual([[{ ok: false }]]);
    world.chrome.scripting.insertCSS = never;
    expect(await openFeed()).toEqual([[{ ok: false }]]);
  });

  it('keeps the request whose answer froze the page', async () => {
    const world = await recording();
    sendRequest(world, 'loop');
    world.cdp(1, 'Network.responseReceived', { requestId: 'loop', response: { status: 200 } });
    // Chrome gives up on open commands when the debugger leaves.
    let giveUp = () => {};
    world.sendCommand.mockImplementation((_tab, _method, _params, done) => {
      giveUp = () => {
        Object.assign(world.chrome.runtime, { lastError: { message: 'Detached while handling command.' } });
        done({});
        Object.assign(world.chrome.runtime, { lastError: undefined });
      };
    });
    const { detach } = world.chrome.debugger;
    world.chrome.debugger.detach = (tab, done) => {
      giveUp();
      detach(tab, done);
    };
    finishRequest(world, 'loop');
    await world.send({ kind: 'session/stop' });
    expect(world.stored('net-request').map((e) => e.payload)).toMatchObject([
      { status: 200, responseBody: { present: false } },
    ]);
  });
});

describe('a paused recording', () => {
  it('keeps no socket message from the pause', async () => {
    const world = await recording();
    openSocket(world);
    socketMessage(world, 'before');
    await world.send({ kind: 'session/pause' });
    socketMessage(world, 'during');
    await world.send({ kind: 'session/resume' });
    socketMessage(world, 'after');
    await world.send({ kind: 'session/stop' });
    expect(socketTexts(world)).toEqual([['before', 'after']]);
  });

  it('keeps no request sent during the pause, also when it is answered later', async () => {
    const world = await recording();
    sendRequest(world, 'before');
    await world.send({ kind: 'session/pause' });
    sendRequest(world, 'during');
    await world.send({ kind: 'session/resume' });
    sendRequest(world, 'after');
    for (const id of ['before', 'during', 'after']) finishRequest(world, id);
    await world.send({ kind: 'session/stop' });
    expect(paths(world)).toEqual(['before', 'after']);
  });

  it('keeps the socket messages from before the pause when it is stopped from there', async () => {
    const world = await recording();
    openSocket(world);
    socketMessage(world, 'before');
    await world.send({ kind: 'session/pause' });
    socketMessage(world, 'during');
    await world.send({ kind: 'session/stop' });
    expect(socketTexts(world)).toEqual([['before']]);
  });

  it('keeps only an unanswered request from before the pause when it is stopped from there', async () => {
    const world = await recording();
    sendRequest(world, 'before');
    await world.send({ kind: 'session/pause' });
    sendRequest(world, 'during');
    await world.send({ kind: 'session/stop' });
    expect(paths(world)).toEqual(['before']);
  });

  it('keeps the messages of a socket that closes during the pause', async () => {
    const world = await recording();
    openSocket(world);
    socketMessage(world, 'before');
    await world.send({ kind: 'session/pause' });
    world.cdp(1, 'Network.webSocketClosed', { requestId: 'chat' });
    await world.send({ kind: 'session/stop' });
    expect(socketTexts(world)).toEqual([['before']]);
  });

  it('keeps a request that failed just before the pause, without a picture from the pause', async () => {
    const world = await recording({ screenshotPolicy: 'key-moments' });
    let giveBody = (_result: object) => {};
    world.sendCommand.mockImplementation((_tab, method, _params, done) => {
      if (method === 'Network.getResponseBody') giveBody = done;
      else done({});
    });
    sendRequest(world, 'save');
    world.cdp(1, 'Network.responseReceived', { requestId: 'save', response: { status: 500 } });
    finishRequest(world, 'save');
    await world.send({ kind: 'session/pause' });
    world.takePicture.mockClear();
    giveBody({ body: 'Out of order' });
    await new Promise((resolve) => setTimeout(resolve));
    await world.send({ kind: 'session/stop' });
    expect(world.stored('net-request').map((e) => e.payload.responseBody?.text)).toEqual(['Out of order']);
    expect(world.takePicture).not.toHaveBeenCalled();
  });

  it('leaves out a request that is answered during the pause', async () => {
    const world = await recording();
    sendRequest(world, 'answered');
    sendRequest(world, 'failed');
    await world.send({ kind: 'session/pause' });
    finishRequest(world, 'answered');
    world.cdp(1, 'Network.loadingFailed', { requestId: 'failed', errorText: 'net::ERR_FAILED' });
    await world.send({ kind: 'session/stop' });
    expect(world.stored('net-request')).toEqual([]);
  });

  it('leaves out a page that was opened in a new tab then, also when it is there only later', async () => {
    const world = await recording();
    world.sendCommand.mockImplementation((_tab, method, _params, done) =>
      done(method === 'Network.getResponseBody' ? { body: '<h1>Jane</h1>' } : {}));
    await world.send({ kind: 'session/pause' });
    // It has asked for its page before the recorder came.
    world.chrome.tabs.onCreated.fire({ id: 2, openerTabId: 1 });
    await vi.waitFor(() => expect(world.sendMessage).toHaveBeenCalledWith(2, expect.anything()));
    await world.send({ kind: 'session/resume' });
    for (const requestId of ['page', 'picture']) {
      world.cdp(2, 'Network.responseReceived', { requestId, response: { status: 200, headers: { 'x-name': 'Jane' }, mimeType: 'text/html' } });
    }
    world.cdp(2, 'Network.loadingFinished', { requestId: 'page' });
    world.cdp(2, 'Network.loadingFailed', { requestId: 'picture', errorText: 'net::ERR_FAILED' });
    await world.send({ kind: 'session/stop' });
    expect(world.stored('net-request')).toEqual([]);
  });

  it('does not tell where a tab went then, only where it is afterwards', async () => {
    const world = await recording();
    const { webNavigation, tabs } = world.chrome;
    /** Tab 1 loads a page, and goes on in it without loading another. */
    const visit = async (url: string, transitionType = 'link') => {
      Object.assign(await tabs.get(1), { url, title: `Title of ${url}` });
      webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, url, transitionType });
      webNavigation.onHistoryStateUpdated.fire({ tabId: 1, frameId: 0, url: `${url}/part` });
      Object.assign(await tabs.get(1), { url: `${url}/part` });
    };
    await visit('https://app.example/before');
    await world.send({ kind: 'session/pause' });
    await visit('https://bank.example/account');
    Object.assign(await tabs.get(2), { url: 'https://mail.example/inbox', title: 'Mail from Jane' });
    tabs.onCreated.fire({ id: 2, openerTabId: 1 });
    await vi.waitFor(() => expect(world.sendMessage).toHaveBeenCalledWith(2, expect.anything()));
    await world.send({ kind: 'note/add', text: 'signed in' });
    const state = await world.send({ kind: 'session/getState' });
    expect(JSON.stringify([state, world.sessions(), world.stored('nav'), world.stored('tab-opened')])).not.toMatch(/bank\.example|mail\.example|Jane/);

    await visit('https://app.example/after');
    Object.assign(await tabs.get(2), { url: 'https://app.example/print', title: 'Print' });
    await world.send({ kind: 'session/resume' });
    await world.send({ kind: 'session/stop' });
    expect(world.sessions()[0]!.tabs.map(({ url, title }) => [url, title])).toEqual([
      ['https://app.example/after/part', 'Title of https://app.example/after'], ['https://app.example/print', 'Print'],
    ]);
    expect(world.stored('nav').map((e) => [e.tabId, e.payload.url])).toEqual([
      [1, 'https://app.example/before'], [1, 'https://app.example/after/part'], [2, 'https://app.example/print'],
    ]);
  });

  it('does not say that a page is new which was there before it', async () => {
    const world = await recording();
    world.chrome.webNavigation.onHistoryStateUpdated.fire({ tabId: 1, frameId: 0, url: 'https://app.example/1?step=2' });
    Object.assign(await world.chrome.tabs.get(1), { url: 'https://app.example/1?step=2' });
    await world.send({ kind: 'session/pause' });
    await world.send({ kind: 'session/resume' });
    await world.send({ kind: 'session/stop' });
    expect(world.stored('nav')).toEqual([]);
  });

  it('does not mention a tab that was only there during it', async () => {
    const world = await recording();
    await world.send({ kind: 'session/pause' });
    world.chrome.tabs.onCreated.fire({ id: 2, openerTabId: 1 });
    await vi.waitFor(() => expect(world.sendMessage).toHaveBeenCalledWith(2, expect.anything()));
    world.sendMessage.mockClear();
    await world.send({ kind: 'session/stop' });
    expect(world.sessions()[0]!.tabs.map((tab) => tab.tabId)).toEqual([1]);
    expect(world.sendMessage).toHaveBeenCalledWith(2, expect.objectContaining({ kind: 'content/setActive', active: false }));
    expect(world.attached.size).toBe(0);
  });

  it('takes no picture on its own, but one that the person asks for', async () => {
    const world = await recording();
    vi.useFakeTimers();
    await world.send({ kind: 'capture/event', event: { type: 'click', payload: { descriptor: { tag: 'button' }, modifiers: [] } } }, 1);
    await world.send({ kind: 'session/pause' });
    world.takePicture.mockClear();
    await vi.advanceTimersByTimeAsync(2000);
    expect(world.takePicture).not.toHaveBeenCalled();
    await world.send({ kind: 'screenshot/capture' });
    expect(world.takePicture).toHaveBeenCalledTimes(1);
  });

  it('is over only once when Resume is pressed twice', async () => {
    const world = await recording();
    world.sendCommand.mockImplementation((_tab, method, _params, done) =>
      done(method === 'Network.getResponseBody' ? { body: 'Card declined' } : {}));
    await world.send({ kind: 'session/pause' });
    await world.send({ kind: 'session/resume' });
    sendRequest(world, 'pay');
    world.cdp(1, 'Network.responseReceived', { requestId: 'pay', response: { status: 402, headers: {}, mimeType: 'text/plain' } });
    world.sendMessage.mockClear();
    expect(await world.send({ kind: 'session/resume' })).toEqual({ ok: true });
    // The page would drop what it has not sent yet.
    expect(world.sendMessage).not.toHaveBeenCalled();
    finishRequest(world, 'pay');
    await world.send({ kind: 'session/stop' });
    expect(world.stored('net-request').map((e) => e.payload.responseBody?.text)).toEqual(['Card declined']);
  });

  it('keeps no console message from the pause', async () => {
    const world = await recording();
    vi.useFakeTimers();
    await world.send({ kind: 'session/pause' });
    log(world, 'during');
    await world.send({ kind: 'session/resume' });
    await vi.advanceTimersByTimeAsync(1000);
    await world.send({ kind: 'session/stop' });
    expect(world.stored('console')).toEqual([]);
  });

  it('keeps nothing from the pause when the recorder restarts during it', async () => {
    const world = await recording();
    await world.send({ kind: 'session/pause' });
    await world.restart();
    await vi.waitFor(async () =>
      expect(await world.send({ kind: 'session/getState' })).toMatchObject({ paused: true }),
    );
    sendRequest(world, 'during');
    await world.send({ kind: 'session/resume' });
    finishRequest(world, 'during');
    await world.send({ kind: 'session/stop' });
    expect(paths(world)).toEqual([]);
  });

  it('keeps no file the page uploads, but one that is attached by hand', async () => {
    const world = await recording();
    await world.send({ kind: 'session/pause' });
    const payload = { fileName: 'passport.pdf', mime: 'application/pdf', size: 6 };
    const dataUrl = 'data:application/pdf,secret';
    await world.send({ kind: 'capture/fileBlob', event: { type: 'file-captured', payload }, dataUrl }, 1);
    // A large file is only mentioned by its name.
    const event = { type: 'file-captured' as const, payload: { ...payload, metadataOnly: true } };
    await world.send({ kind: 'capture/event', event }, 1);
    await world.send({ kind: 'file/attach', fileName: 'notes.txt', mime: 'text/plain', dataUrl: 'data:,notes' });
    await world.send({ kind: 'session/stop' });
    expect(world.stored('file-captured')).toEqual([]);
    expect(world.stored('file-attached').map((e) => e.payload.fileName)).toEqual(['notes.txt']);
    expect(world.assets().map((a) => a.mime)).toEqual(['text/plain']);
  });
});
