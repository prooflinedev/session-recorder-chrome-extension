import { beforeEach, describe, expect, it } from 'vitest';
import type { CaptureSettings, RawEvent } from '@/lib/session/types';
import { makeDefaultSettings } from '@/lib/session/settings';
import { DialogCapturer } from './dialogs';

describe('DialogCapturer', () => {
  let emitted: RawEvent<'dialog'>[];
  let settings: CaptureSettings;
  let cap: DialogCapturer;

  const open = (type: string, message: string, tabId = 1) =>
    cap.handle(tabId, 'Page.javascriptDialogOpening', { type, message });
  const close = (result: boolean, userInput = '', tabId = 1) =>
    cap.handle(tabId, 'Page.javascriptDialogClosed', { result, userInput });

  beforeEach(() => {
    emitted = [];
    settings = makeDefaultSettings();
    cap = new DialogCapturer(
      (raw) => emitted.push(raw as RawEvent<'dialog'>),
      () => settings,
    );
  });

  it('records a confirm with the choice the user made', () => {
    open('confirm', 'Delete this?');
    expect(emitted).toHaveLength(0);
    close(false);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.payload).toEqual({ kind: 'confirm', message: 'Delete this?', accepted: false });
  });

  it('keeps the answer to an ordinary prompt', () => {
    open('prompt', 'New folder name');
    close(true, 'Invoices');
    expect(emitted[0]!.payload.input).toBe('Invoices');
  });

  it('masks the answer to a prompt that asks for a secret', () => {
    open('prompt', 'Enter your password');
    close(true, 'hunter2');
    expect(emitted[0]!.payload.input).toBe('«redacted»');
  });

  it('records a dialog left open when recording stops, once', () => {
    open('alert', 'Saved');
    cap.flush();
    close(true);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.payload.accepted).toBeUndefined();
  });

  it('flushes only the tab that detached', () => {
    open('alert', 'one', 1);
    open('alert', 'two', 2);
    cap.flush(2);
    expect(emitted.map((e) => e.payload.message)).toEqual(['two']);
  });

  it('ignores other Page events', () => {
    cap.handle(1, 'Page.loadEventFired', {});
    close(true);
    expect(emitted).toHaveLength(0);
  });
});
