#!/usr/bin/env node
/**
 * Records a test page in real Safari, with no clicks, and checks what was
 * captured: network (fetch, XHR, failures, a subframe), console, errors, SPA
 * routes, screenshots and the page-capture note.
 *
 *   node scripts/safari/safari-check.mjs            build a check build, install, run
 *   node scripts/safari/safari-check.mjs --no-build run against the installed build
 *
 * Needs, once: Session Recorder turned on in Safari Settings > Extensions and
 * allowed on all websites (or on 127.0.0.1). SR_TEAM_ID must be set to build.
 * The page opens in a new Safari window of its own, which is closed afterwards.
 * Screenshots only work while Safari is the frontmost app.
 *
 * Afterwards a normal development build is installed again, so the check
 * build doesn't stay in Safari (--keep-check-build keeps it).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
// Must match CHECK_ORIGIN in lib/dev/safari-check.ts.
const PORT = 18795;
const osa = (script) => execFileSync('osascript', ['-e', script], { encoding: 'utf8' }).trim();

/** Replace the check build with a normal development build. */
function restoreDevBuild() {
  if (!installedCheckBuild || process.argv.includes('--keep-check-build')) return;
  const env = { ...process.env };
  delete env.WXT_SR_SAFARI_CHECK;
  execFileSync(path.join(here, 'build.sh'), ['dev'], { cwd: root, stdio: 'ignore', env });
  execFileSync(path.join(here, 'install-dev.sh'), [], { cwd: root, stdio: 'ignore', env });
  console.log('Reinstalled a normal development build.');
}

// Set once the check build may be installed: from then on, whatever happens,
// a normal development build is put back (finally, below).
let installedCheckBuild = false;

async function main() {
  if (!process.argv.includes('--no-build')) {
    installedCheckBuild = true;
    execFileSync(path.join(here, 'build.sh'), ['dev'], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, WXT_SR_SAFARI_CHECK: 'true' },
    });
    execFileSync(path.join(here, 'install-dev.sh'), [], { cwd: root, stdio: 'inherit' });
  }

  let resolveResult;
  const result = new Promise((r) => (resolveResult = r));
  const server = createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const send = (status, type, body) => {
      res.writeHead(status, { 'content-type': type });
      res.end(body);
    };
    if (url.pathname === '/__sr_check' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        send(204, 'text/plain', '');
        try {
          resolveResult(JSON.parse(body));
        } catch {
          resolveResult({ ok: false, error: 'unreadable result' });
        }
      });
      return;
    }
    if (url.pathname === '/check.html') return send(200, 'text/html', readFileSync(path.join(here, 'check-page.html')));
    if (url.pathname === '/check-frame.html') return send(200, 'text/html', readFileSync(path.join(here, 'check-frame.html')));
    if (url.pathname === '/api/items' && req.method === 'GET') return send(200, 'application/json', JSON.stringify({ items: [1, 2, 3] }));
    if (url.pathname.startsWith('/api/')) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => send(req.method === 'POST' ? 201 : 200, 'application/json', JSON.stringify({ path: url.pathname, got: body })));
      return;
    }
    send(404, 'text/plain', 'not found');
  });
  await new Promise((r, reject) => {
    server.once('error', reject); // a busy port fails the check (and still restores the build)
    server.listen(PORT, '127.0.0.1', r);
  });

  execFileSync('open', ['-a', 'Safari']); // screenshots need Safari in front
  const windowId = osa(`tell application "Safari"
    make new document with properties {URL:"http://127.0.0.1:${PORT}/check.html#sr-check"}
    return id of front window
  end tell`);

  const timeout = new Promise((r) => setTimeout(() => r({ ok: false, error: 'no result in 90 s (is the extension on and allowed on 127.0.0.1?)' }), 90_000));
  const outcome = await Promise.race([result, timeout]);
  try {
    osa(`tell application "Safari" to close (every window whose id is ${windowId})`);
  } catch {
    /* already closed */
  }
  server.close();

  if (!outcome.ok) {
    console.error(`FAIL ${outcome.error}`);
    return 1;
  }

  const events = outcome.events;
  const net = events.filter((e) => e.type === 'net-request');
  const has = (label, ok, detail = '') => ({ label, ok: !!ok, detail });
  const byUrl = (part, method) => net.find((e) => e.url?.includes(part) && (!method || e.method === method));
  const checks = [
    has('page-capture note', events.some((e) => e.type === 'session-note' && /captured from inside the page/.test(e.text ?? ''))),
    has('fetch GET with response body', /"items"/.test(byUrl('/api/items?q=1', 'GET')?.responseBody ?? ''), JSON.stringify(byUrl('/api/items?q=1'))),
    has('fetch POST with request body', /sr-check-item/.test(byUrl('/api/items', 'POST')?.requestBody ?? '') && byUrl('/api/items', 'POST')?.status === 201),
    has('XHR PUT with bodies', /xhr/.test(byUrl('/api/xhr', 'PUT')?.requestBody ?? '') && byUrl('/api/xhr', 'PUT')?.status === 200),
    has('failed request', byUrl('127.0.0.1:1/unreachable')?.failed === true),
    has('subframe fetch', !!byUrl('/api/frame')),
    has('console log and warn', events.some((e) => e.type === 'console' && /sr-check-log 3/.test(e.text ?? '')) && events.some((e) => e.type === 'console' && e.level === 'warn' && /sr-check-warn/.test(e.text ?? ''))),
    has('uncaught error', events.some((e) => e.type === 'error' && /sr-check-throw/.test(e.message ?? ''))),
    has('unhandled rejection', events.some((e) => e.type === 'error' && /sr-check-reject/.test(e.message ?? ''))),
    has('SPA route', events.some((e) => e.type === 'spa-route' && /step=2/.test(e.url ?? ''))),
    has('screenshot', events.some((e) => e.type === 'screenshot')),
  ];
  for (const c of checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${!c.ok && c.detail ? `: ${c.detail}` : ''}`);
  const counts = {};
  for (const e of events) counts[e.type] = (counts[e.type] ?? 0) + 1;
  console.log('events:', JSON.stringify(counts));
  // Each run reinstalls the extension; recordings from earlier runs must remain.
  console.log(`recordings already stored when this run started: ${outcome.storedBefore ?? 'unknown'}`);
  const failed = checks.filter((c) => !c.ok).length;
  console.log(failed ? `${failed} failed` : 'all passed');
  if (failed && process.env.SR_CHECK_DUMP) console.log(JSON.stringify(events, null, 2));
  return failed ? 1 : 0;
}

let code = 1;
try {
  code = await main();
} catch (e) {
  console.error(`FAIL ${e?.message ?? e}`);
} finally {
  try {
    restoreDevBuild();
  } catch (e) {
    console.error(`Could not reinstall a normal development build: ${e?.message ?? e}`);
    code = 1;
  }
}
process.exit(code);
