// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { restoreFeed } from '@/lib/session/live-feed';
import { Timeline } from '@/entrypoints/sidepanel/components/Timeline';

const { session, events } = new SessionBuilder()
  .net('GET', 'wss://example.com/chat', { status: 101 })
  .net('GET', 'wss://example.com/denied', { status: 403 })
  .net('GET', 'wss://example.com/open', { status: 101 })
  .net('GET', 'wss://example.com/unknown')
  .build();
for (const event of events) {
  if (event.type !== 'net-request') continue;
  const p = event.payload;
  p.websocket = true;
  p.failed = !p.url.endsWith('/open');
  if (p.url.endsWith('/unknown')) delete p.status;
}

vi.mock('@/lib/storage', () => ({
  getSession: async () => session,
  getEvents: async () => events,
  getAssets: async () => [],
}));
vi.mock('@/lib/messaging', () => ({ onBroadcast: vi.fn() }));
const state = { feed: restoreFeed(events, []), attachedTabIds: [1] };
vi.mock('@/entrypoints/sidepanel/store', () => ({
  useSidepanel: (select: (value: typeof state) => unknown) => select(state),
}));

it('shows handshake statuses alongside failures in the HTML report', async () => {
  history.replaceState(null, '', '?session=test&level=L0');
  document.body.innerHTML = `
    <div id="bar-title"></div><div id="bar-meta"></div><div id="bar-levels"></div>
    <button id="download"></button><button id="download-markdown"></button><main id="report"></main>`;
  await import('@/entrypoints/report/main');
  await vi.waitFor(() => expect(document.querySelector('.r-net__status')).toBeTruthy());
  const labels = Array.from(document.querySelectorAll('.r-net__status'), (el) => el.textContent);
  expect(labels).toEqual(
    expect.arrayContaining(['101 FAILED', '403 FAILED', 'failed', '101 · 42ms']),
  );
});

it('shows handshake statuses alongside failures in the live timeline', () => {
  const html = renderToStaticMarkup(createElement(Timeline));
  expect(html).toContain('101 FAILED');
  expect(html).toContain('403 FAILED');
});
