// @vitest-environment jsdom
// Both scripts that run in a recorded page: one covers the picture, the other records what happens.
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import interactions from '@/entrypoints/interactions.content';
import privacy from '@/entrypoints/privacy.content';
import { onContentMessage, sendMessage } from '@/lib/messaging';

vi.mock('@/lib/messaging', () => ({ onContentMessage: vi.fn(), sendMessage: vi.fn(async () => ({ ok: true, active: false })) }));

let tellPrivacy: (message: unknown) => void;
beforeAll(async () => {
  vi.stubGlobal('chrome', { runtime: { onMessage: { addListener: (listener: (message: unknown, sender: unknown, reply: () => void) => void) => {
    tellPrivacy = (message) => listener(message, {}, () => {});
  } } } });
  vi.stubGlobal('PointerEvent', MouseEvent);
  await privacy.main({} as never);
  await interactions.main({} as never);
  vi.mocked(onContentMessage).mock.calls.at(-1)![0]({ kind: 'content/setActive', active: true });
});
beforeEach(() => {
  vi.useFakeTimers();
  tellPrivacy({ kind: 'privacy/clear' });
  document.body.innerHTML = '<main><p id="who">Jane Doe, <b>born 1990</b></p><p id="city">Pune</p><label>Reference <input name="ref"></label><section><h2>Orders</h2></section></main>';
  vi.mocked(sendMessage).mockClear();
});

/** Mask element, then a click on it. */
function mask(selector: string) {
  tellPrivacy({ kind: 'privacy/pick', rectangle: false });
  const el = document.querySelector(selector)!;
  for (const kind of ['pointerdown', 'pointerup', 'click']) el.dispatchEvent(new PointerEvent(kind, { bubbles: true, cancelable: true }));
}
const click = (selector: string) => document.querySelector<HTMLElement>(selector)!.click();
function type(value: string) {
  const box = document.querySelector('input')!;
  box.value = value;
  box.dispatchEvent(new Event('input', { bubbles: true }));
  vi.advanceTimersByTime(1000);
}
const told = (kind: string) => JSON.stringify(vi.mocked(sendMessage).mock.calls.map(([message]) => message).filter((message) => message.kind === kind));

it('records no text from a part that was masked by hand, nor around or inside it', () => {
  mask('#who');
  for (const selector of ['#who', '#who b', 'main']) click(selector);
  expect(told('capture/event')).not.toMatch(/Jane|1990/);
  click('#city');
  expect(told('capture/event')).toContain('Pune');
});

it('records nothing typed into a field that was masked by hand, and keeps it out of requests', () => {
  mask('input');
  type('DE89370400440532013000');
  expect(told('capture/event')).toContain('"redacted":true');
  expect(told('capture/event')).not.toContain('DE89');
  expect(told('capture/typed')).toContain('DE89370400440532013000');
});

it('records text again after the masks were cleared', () => {
  mask('#who');
  tellPrivacy({ kind: 'privacy/clear' });
  click('#who');
  expect(told('capture/event')).toContain('Jane Doe');
});
