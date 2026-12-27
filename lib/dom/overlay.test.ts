// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { attachAnnotationRoot } from './overlay';

it('keeps controls inside the editor and accepts no synthetic actions', () => {
  const host = document.createElement('div');
  const root = attachAnnotationRoot(host);
  const control = document.createElement('button');
  root.append(control);
  expect(host.shadowRoot).toBeNull();

  const activate = vi.fn();
  for (const type of ['pointerdown', 'pointerup', 'click', 'input', 'keydown']) {
    control.addEventListener(type, activate);
    control.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
  }
  expect(activate).not.toHaveBeenCalled();
});
