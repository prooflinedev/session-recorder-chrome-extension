import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReplayCapture } from './capture';
import { REDACTED } from '../capture/redaction';
import { makeDefaultSettings } from '../session/settings';
afterEach(() => vi.useRealTimers());
describe('ReplayCapture', () => {
  it('redacts network URLs before buffering and never retains headers or bodies', () => {
    const c = new ReplayCapture(1, makeDefaultSettings());
    c.handle('Network.requestWillBeSent', {requestId:'a',request:{url:'https://example.test/?token=secret',method:'POST',headers:{Authorization:'secret'},postData:'secret'}});
    c.handle('Network.loadingFailed',{requestId:'a',errorText:'offline'});
    const events = c.buffer.snapshot('s',0,Date.now());
    expect(JSON.stringify(events)).not.toContain('secret');
    expect(events.at(-1)?.payload).toMatchObject({failed:true});
    c.clear();
  });
  it('hides URL keys in both pending and completed requests', () => {
    const c = new ReplayCapture(1, makeDefaultSettings());
    c.handle('Network.requestWillBeSent', {
      requestId: 'a', request: { url: 'https://example.test/?key=sample&page=2', method: 'GET' },
    });
    const url = `https://example.test/?key=${REDACTED}&page=2`;
    expect(c.buffer.snapshot('s', 0, Date.now())[0]?.payload).toMatchObject({ url, unfinished: true });
    c.handle('Network.responseReceived', { requestId: 'a', response: { status: 200 } });
    c.handle('Network.loadingFinished', { requestId: 'a' });
    expect(c.buffer.snapshot('s', 0, Date.now())[0]?.payload).toMatchObject({ url, status: 200 });
  });

  it('marks requests still in progress at save without changing a previous snapshot', () => {
    const c = new ReplayCapture(1, makeDefaultSettings());
    c.handle('Network.requestWillBeSent', { requestId: 'a', request: { url: 'https://example.test/' } });
    c.handle('Network.responseReceived', { requestId: 'a', response: { status: 200 } });
    const before = c.buffer.snapshot('s', 0, Date.now());
    c.handle('Network.loadingFinished', { requestId: 'a' });
    expect(before[0]?.payload).toMatchObject({ unfinished: true, status: 200 });
    const after = c.buffer.snapshot('s', 0, Date.now());
    expect(after).toHaveLength(1);
    expect(after[0]?.payload).not.toHaveProperty('unfinished');
  });

  it('keeps every step of a redirected request', () => {
    const c = new ReplayCapture(1, makeDefaultSettings());
    c.handle('Network.requestWillBeSent', { requestId: 'a', request: { url: 'https://example.test/session', method: 'POST' } });
    c.handle('Network.requestWillBeSent', { requestId: 'a', request: { url: 'https://example.test/home', method: 'GET' }, redirectResponse: { status: 303 } });
    c.handle('Network.responseReceived', { requestId: 'a', response: { status: 200 } });
    c.handle('Network.loadingFinished', { requestId: 'a' });
    expect(c.buffer.snapshot('s', 0, Date.now()).map(({ payload }) => payload)).toMatchObject([
      { method: 'POST', url: 'https://example.test/session', status: 303, failed: false },
      { method: 'GET', url: 'https://example.test/home', status: 200, failed: false },
    ]);
    c.clear();
  });
  it('saves pending console activity and discards timers on interruption', () => {
    vi.useFakeTimers(); const c = new ReplayCapture(1,makeDefaultSettings());
    c.handle('Runtime.consoleAPICalled',{type:'log',args:[{type:'string',value:'hello'}]});
    c.flush(); expect(c.buffer.snapshot('s',0,Date.now())).toHaveLength(1);
    c.handle('Runtime.consoleAPICalled',{type:'log',args:[{type:'string',value:'later'}]});
    c.clear(); vi.advanceTimersByTime(2000);
    expect(c.buffer.snapshot('s',0,Date.now())).toEqual([]);
  });
  it('cleans the address of a page before it cuts a very long one', () => {
    const c = new ReplayCapture(1, makeDefaultSettings());
    c.add({type:'spa-route',tabId:1,payload:{url:`https://example.test/#token=${'x'.repeat(5000)}&page=${'y'.repeat(5000)}`,method:'pushState'}});
    const [event] = c.buffer.snapshot('s',0,Date.now());
    const { url } = event!.payload as { url: string };
    expect(url).toHaveLength(4096);
    expect(url).toMatch(/^https:\/\/example\.test\/#token=«redacted»&page=y+$/);
  });
  it('buffers only redacted metadata while attaching and keeps pending requests linked', () => {
    const active = new ReplayCapture(1, makeDefaultSettings());
    const arriving = active.prepareTab(2);
    const secret = 'fake-private-test';
    arriving.handle('Network.requestWillBeSent', { requestId: 'r', request: {
      url: 'https://example.test/?token=' + secret, headers: { authorization: secret }, postData: secret,
    } });
    expect(JSON.stringify(arriving.buffer.snapshot('s', 0, Date.now()))).not.toContain(secret);
    expect(active.buffer.snapshot('s', 0, Date.now())).toEqual([]);
    active.switchTab(arriving);
    active.handle('Network.responseReceived', { requestId: 'r', response: { status: 204 } });
    active.handle('Network.loadingFinished', { requestId: 'r' });
    const events = active.buffer.snapshot('s', 0, Date.now());
    expect(events).toMatchObject([{ tabId: 2, payload: { status: 204 } }]);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(arriving.buffer.snapshot('s', 0, Date.now())).toEqual([]);
  });

  it('discards a cancelled handoff including delayed console events', () => {
    vi.useFakeTimers();
    const active = new ReplayCapture(1, makeDefaultSettings());
    const arriving = active.prepareTab(2);
    arriving.handle('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'test' }] });
    arriving.clear();
    vi.advanceTimersByTime(2000);
    expect(arriving.buffer.snapshot('s', 0, Date.now())).toEqual([]);
    expect(active.tabId).toBe(1);
    expect(active.buffer.snapshot('s', 0, Date.now())).toEqual([]);
  });

  it('ignores other tabs and expires incomplete network correlations', () => {
    vi.useFakeTimers(); const c = new ReplayCapture(1,makeDefaultSettings());
    c.add({type:'console',tabId:2,payload:{level:'log',text:'other'}});
    c.handle('Network.requestWillBeSent',{requestId:'a',request:{url:'https://example.test'}});
    vi.advanceTimersByTime(120001);
    c.handle('Network.loadingFailed',{requestId:'a'});
    expect(c.buffer.snapshot('s',0,Date.now())).toEqual([]);
    c.clear();
  });
});
