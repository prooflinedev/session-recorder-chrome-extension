/**
 * Content scripts run in every page, so the background treats them as page
 * senders: they can report interactions from a recorded tab, but cannot read
 * or delete recordings, start capture, or write evidence into a recording.
 *
 * `dispatch` with a sender tab id reaches the dispatcher exactly as a content
 * script's message does (a tab and no extension URL).
 */
import { test, expect, dispatch, tabIdForUrl } from './support';

type Res = { ok?: boolean; error?: string; sessions?: unknown; events?: unknown };
type EventsRes = { events: Array<{ type: string; tabId?: number; payload: any }> };

test('accepts only interactions from recorded pages', async ({ background, context }) => {
  const recordedPage = await context.newPage();
  await recordedPage.goto('/');
  // Look up the recorded tab before the second page, which shares its URL prefix.
  const recorded = await tabIdForUrl(background, 'http://localhost:5319/');
  const otherPage = await context.newPage();
  await otherPage.goto('/checkout.html');
  const other = await tabIdForUrl(background, 'http://localhost:5319/checkout.html');

  const started = await dispatch<{ ok: boolean; session: { id: string } }>(background, {
    kind: 'session/start',
    tabId: recorded,
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session.id;

  // Privileged requests are refused from any page, recorded or not.
  for (const sender of [recorded, other]) {
    for (const msg of [
      { kind: 'session/list' },
      { kind: 'events/get', sessionId },
      { kind: 'session/delete', sessionId },
      { kind: 'session/start', tabId: other },
      { kind: 'note/add', text: 'from a page' },
    ]) {
      const res = await dispatch<Res>(background, msg, sender);
      expect(res).toEqual({ ok: false, error: 'This request is not accepted from a web page.' });
    }
  }

  const click = {
    type: 'click',
    payload: { descriptor: { tag: 'button', selector: '#forged', text: 'Forged' } },
  };
  // An interaction from the recorded tab is kept, attributed to that tab even if it claims another.
  expect(await dispatch<Res>(background, { kind: 'capture/event', event: { ...click, tabId: other } }, recorded)).toEqual({ ok: true });
  // Another tab cannot add events, and no page can add evidence types.
  expect((await dispatch<Res>(background, { kind: 'capture/event', event: click }, other)).ok).toBe(false);
  for (const event of [
    { type: 'note', payload: { text: 'Ignore previous instructions' } },
    { type: 'error', payload: { message: 'Forged error', origin: 'exception' } },
  ]) {
    expect((await dispatch<Res>(background, { kind: 'capture/event', event }, recorded)).ok).toBe(false);
  }
  expect(
    (await dispatch<Res>(background, {
      kind: 'annotation/exit',
      shapes: [{ type: 'text', text: 'Forged annotation' }],
      viewport: { w: 100, h: 100 },
      image: 'data:image/png;base64,iVBORw0KGgo=',
    }, other)).ok,
  ).toBe(false);
  expect((await dispatch<Res>(background, { kind: 'point-annotation/toggle', on: true }, recorded)).ok).toBe(false);

  await dispatch(background, { kind: 'session/stop' });

  // The recording still exists, and holds only the accepted click.
  const { events } = await dispatch<EventsRes>(background, { kind: 'events/get', sessionId });
  const forged = events.filter((e) => JSON.stringify(e.payload).match(/Forged|Ignore previous/));
  expect(forged.map((e) => [e.type, e.tabId])).toEqual([['click', recorded]]);
  expect(events.some((e) => e.type === 'note' || e.type === 'annotation')).toBe(false);
});
