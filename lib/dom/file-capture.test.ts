// @vitest-environment jsdom
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import fileCapture from '@/entrypoints/file-capture.content';
import { onContentMessage, sendMessage } from '@/lib/messaging';

vi.mock('@/lib/messaging', () => ({
  onContentMessage: vi.fn(),
  sendMessage: vi.fn(async () => ({ active: true })),
}));

let receive: Parameters<typeof onContentMessage>[0];
beforeAll(async () => {
  await fileCapture.main({} as never);
  receive = vi.mocked(onContentMessage).mock.calls[0]![0];
  await new Promise((resolve) => setTimeout(resolve));
});
afterEach(() => vi.unstubAllGlobals());

const settle = () => new Promise((resolve) => setTimeout(resolve));

/** Picks a file. It is read when the returned function is called. */
function pick(name: string): () => Promise<unknown> {
  let read = () => {};
  vi.stubGlobal('FileReader', class {
    result = 'data:application/pdf;base64,c2VjcmV0';
    onload?: () => void;
    readAsDataURL() { read = () => this.onload?.(); }
  });
  document.body.innerHTML = '<input type="file">';
  const input = document.querySelector('input')!;
  const file = new File(['secret'], name, { type: 'application/pdf' });
  Object.defineProperty(input, 'files', { value: { length: 1, item: () => file } });
  vi.mocked(sendMessage).mockClear();
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return () => { read(); return settle(); };
}

it('sends a file that the person picked', async () => {
  await pick('notes.pdf')();
  expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: 'capture/fileBlob', event: expect.objectContaining({ type: 'file-captured' }) }));
});

it('keeps a file to itself that was picked during a pause and is still being read when the recording goes on', async () => {
  // The recorder does not listen now, but a page that was open before does not know that.
  const read = pick('passport.pdf');
  receive({ kind: 'content/setActive', active: true, resumed: true });
  await read();
  expect(sendMessage).not.toHaveBeenCalled();
  await pick('notes.pdf')();
  expect(sendMessage).toHaveBeenCalledTimes(1);
});
