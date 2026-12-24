/**
 * What somebody types into private fields, in the installed Google Chrome. A page
 * sends it under names that say nothing, asks for suggestions while it is typed,
 * and repeats it in answers, messages, its address and its title. Nothing that is
 * stored may contain it.
 */
import { expect, test } from '@playwright/test';
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { CHROME, Chrome, loadExtension } from './real-chrome';

const HANDLE = 'demo-person.example', PASSWORD = 'Blue-horse7';
const page = `<!doctype html><title>Sign in</title><body>
<label for=h>Handle</label><input id=h><ul id=list role=listbox></ul>
<label for=p>Password</label><input id=p type=password><button id=go>Sign in</button>
<label for=city>City</label><input id=city><p id=hello>Hello</p>
<script>
  let timer;
  h.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const { actors } = await (await fetch('/find?q=' + encodeURIComponent(h.value) + '&limit=8')).json();
      list.innerHTML = actors.map((actor) => '<li role=option>' + actor.handle + '</li>').join('');
    }, 60);
  };
  list.onclick = (e) => { h.value = e.target.textContent; list.innerHTML = ''; fetch('/who/' + h.value); };
  go.onclick = async () => {
    const { who } = await (await fetch('/go', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a: h.value, b: p.value }) })).json();
    console.log('signed in as ' + who);
    console.error('no picture for ' + who);
    document.title = who;
    history.pushState(null, '', '/profile/' + who);
    hello.textContent = 'Hello ' + who;
  };
</script>`;

const server = http.createServer((req, res) => {
  if (req.url === '/code') {
    res.setHeader('content-type', 'text/html').end(
      '<!doctype html><body>' + '<input maxlength="1">'.repeat(6) +
      `<button>Verify</button><script>
        document.querySelector('button').onclick = async () => {
          const code = Array.from(document.querySelectorAll('input'), el => el.value).join('');
          await fetch('/verify?q=' + code);
          document.title = 'Verified';
        };
      </script>`,
    );
    return;
  }
  const json = (value: object) => res.setHeader('content-type', 'application/json').end(JSON.stringify(value));
  if (req.url!.startsWith('/find')) return json({ actors: [{ handle: HANDLE }, { handle: 'demo-cat.example' }] });
  if (req.url === '/go') return json({ who: HANDLE, message: 'welcome back' });
  res.setHeader('content-type', 'text/html').end(req.url === '/' ? page : 'ok');
});
test.beforeAll(() => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve())));
test.afterAll(() => { server.close(); });
test.skip(!existsSync(CHROME), 'Google Chrome is not installed');

test('a replay hides the submitted code even when its boxes were filled out of order', async () => {
  const chrome = new Chrome();
  try {
    const { request, openTab } = await loadExtension(chrome);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/code`;
    const tabId = await openTab(url);
    const tab = await chrome.attach((target) => target.type === 'page' && target.url === url);
    expect(await request({ kind: 'replay/start', tabId })).toMatchObject({ ok: true });
    const code = '395846';
    for (const i of [1, 0, 2, 3, 4, 5]) {
      await chrome.evaluate(tab, `document.querySelectorAll('input')[${i}].focus()`);
      await chrome.send('Input.insertText', { text: code[i] }, tab);
    }
    await chrome.evaluate(tab, "document.querySelector('button').click()");
    await expect.poll(() => chrome.evaluate(tab, 'document.title')).toBe('Verified');
    const saved = await request<{ ok: boolean; session: { id: string } }>({ kind: 'replay/save' });
    expect(saved.ok).toBe(true);
    const { events } = await request<{ events: unknown[] }>({ kind: 'events/get', sessionId: saved.session.id });
    const recorded = JSON.stringify(events);
    expect(recorded).toContain('/verify?q=«redacted»');
    expect(recorded).not.toContain('/verify?q=' + code);
  } finally {
    await chrome.close();
  }
});

for (const kind of ['recording', 'replay'] as const) {
  test(`a ${kind} stores nothing that was typed into a private field`, async () => {
    test.setTimeout(60_000);
    const chrome = new Chrome();
    try {
      const { worker, request, openTab } = await loadExtension(chrome);
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const tabId = await openTab(url);
      const tab = await chrome.attach((target) => target.type === 'page' && target.url === url);
      expect(await request({ kind: kind === 'replay' ? 'replay/start' : 'session/start', tabId })).toMatchObject({ ok: true });

      const click = async (selector: string) => {
        const [x, y] = await chrome.evaluate<number[]>(tab, `(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
        for (const type of ['mousePressed', 'mouseReleased']) await chrome.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, tab);
      };
      const type = async (text: string) => {
        for (const char of text) await chrome.send('Input.insertText', { text: char }, tab);
      };
      await click('#h');
      // One letter already brings the whole name.
      await type('d');
      await expect.poll(() => chrome.evaluate(tab, 'list.children.length')).toBe(2);
      await type('emo-p');
      // The list for this one comes a moment later.
      await chrome.evaluate(tab, 'new Promise((resolve) => setTimeout(resolve, 300))');
      await click('li');
      await click('#p');
      await type(PASSWORD);
      await click('#go');
      await expect.poll(() => chrome.evaluate(tab, 'hello.textContent')).toBe(`Hello ${HANDLE}`);
      await click('#hello');
      await click('#city');
      await type('Pune');
      await chrome.evaluate(tab, 'new Promise((resolve) => setTimeout(resolve, 1500))');

      await (kind === 'replay'
        ? expect.poll(async () => (await request<{ ok: boolean }>({ kind: 'replay/save' })).ok).toBe(true)
        : request({ kind: 'session/stop' }));
      const stored = await chrome.evaluate<string>(worker, `new Promise((resolve, reject) => {
        const open = indexedDB.open('session-recorder');
        open.onerror = () => reject(open.error);
        open.onsuccess = async () => {
          const texts = [];
          for (const name of open.result.objectStoreNames) {
            const all = open.result.transaction(name).objectStore(name).getAll();
            for (const item of await new Promise((done) => { all.onsuccess = () => done(all.result); })) {
              texts.push(JSON.stringify(item), item.kind === 'net-body' ? await item.blob.text() : '');
            }
          }
          resolve(texts.join('\\n'));
        };
      })`);
      for (const kept of ['Pune', '/find?q=d&limit=8', '/find?q=«redacted»&limit=8', '/who/«redacted»', 'signed in as «redacted»', 'no picture for «redacted»', '/profile/«redacted»', 'Hello «redacted»']) {
        expect(stored).toContain(kept);
      }
      if (kind === 'recording') expect(stored).toContain('welcome back');
      expect(stored.match(/.{0,120}(?:demo-|Blue-horse).{0,60}/g)).toBeNull();
      expect(await chrome.evaluate(worker, 'chrome.storage.local.get().then((all) => JSON.stringify(all))')).not.toMatch(/demo-|Blue-horse/);
    } finally {
      await chrome.close();
    }
  });
}
