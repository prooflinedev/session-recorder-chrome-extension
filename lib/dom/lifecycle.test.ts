// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { onDocumentResumed } from './lifecycle';

function pageshow(persisted: boolean): Event {
  const e = new Event('pageshow');
  Object.defineProperty(e, 'persisted', { value: persisted });
  return e;
}

describe('onDocumentResumed', () => {
  let stop: (() => void) | undefined;
  afterEach(() => stop?.());

  it('fires when the page is restored from the back/forward cache', () => {
    const listener = vi.fn();
    stop = onDocumentResumed(listener);
    window.dispatchEvent(pageshow(true));
    window.dispatchEvent(pageshow(true));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('ignores the pageshow of a normal load', () => {
    const listener = vi.fn();
    stop = onDocumentResumed(listener);
    window.dispatchEvent(pageshow(false));
    expect(listener).not.toHaveBeenCalled();
  });

  it('fires when a prerendered document is activated', () => {
    const listener = vi.fn();
    stop = onDocumentResumed(listener);
    document.dispatchEvent(new Event('prerenderingchange'));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('stops after the returned function is called', () => {
    const listener = vi.fn();
    onDocumentResumed(listener)();
    window.dispatchEvent(pageshow(true));
    document.dispatchEvent(new Event('prerenderingchange'));
    expect(listener).not.toHaveBeenCalled();
  });
});
