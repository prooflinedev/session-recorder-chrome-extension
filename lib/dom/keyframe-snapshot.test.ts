// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ANNOTATION_HOST_ID,
  POINT_ANNOTATION_HOST_ID,
} from '@/lib/dom/overlay';
import {
  MAX_KEYFRAME_CONTROLS,
  captureKeyframeDomSnapshot,
} from './keyframe-snapshot';

function mount(html: string): void {
  document.title = 'Apply — Senior Staff Engineer';
  document.body.innerHTML = html;
}

describe('captureKeyframeDomSnapshot', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('scopes interactive controls to the topmost open dialog while ignoring background page clutter', () => {
    mount(`
      <header>
        <button id="bg-nav-home">Home</button>
        <button id="bg-nav-jobs">Jobs</button>
      </header>
      <dialog id="closed-modal">
        <h2>Old Closed Step</h2>
        <button id="closed-btn">Should Not Appear</button>
      </dialog>
      <div id="easy-apply-modal" role="dialog" aria-modal="true">
        <h2>Work Authorization</h2>
        <label for="city-input">Current city</label>
        <input id="city-input" type="text" value="Los Angeles, CA" required />
        <fieldset>
          <legend>Will you now or in the future require sponsorship?</legend>
          <label><input type="radio" name="sponsor" value="yes" /> Yes</label>
          <label><input type="radio" name="sponsor" value="no" checked /> No</label>
        </fieldset>
        <label for="exp-level">Experience tier</label>
        <select id="exp-level" required>
          <option value="" disabled>Select one</option>
          <option value="staff" selected>Staff / Principal</option>
          <option value="senior">Senior</option>
        </select>
        <button data-testid="easy-apply-next">Next</button>
      </div>
    `);

    const snap = captureKeyframeDomSnapshot(document);
    expect(snap.activeModal).toEqual({
      selector: '#easy-apply-modal',
      heading: 'Work Authorization',
      role: 'dialog',
    });

    const ids = snap.controls.map(
      (c) => c.descriptor.id ?? c.descriptor.selector,
    );
    expect(ids).not.toContain('bg-nav-home');
    expect(ids).not.toContain('closed-btn');
    expect(ids).toContain('city-input');
    expect(ids).toContain('exp-level');
    expect(ids).toContain('[data-testid="easy-apply-next"]');

    const city = snap.controls.find((c) => c.descriptor.id === 'city-input')!;
    expect(city.label).toBe('Current city');
    expect(city.required).toBe(true);
    expect(city.filled).toBe(true);

    const radios = snap.controls.filter((c) => c.inputType === 'radio');
    expect(radios).toHaveLength(2);
    expect(radios[0]?.heading).toBe(
      'Will you now or in the future require sponsorship?',
    );
    expect(radios[1]?.checked).toBe(true);

    const select = snap.controls.find((c) => c.descriptor.id === 'exp-level')!;
    expect(select.descriptor.text).toBe('Staff / Principal');
    expect(select.options).toEqual(['Staff / Principal', 'Senior']);
  });

  it('extracts visible [role="alert"], [aria-live="assertive"], and [aria-invalid="true"] messages', () => {
    mount(`
      <form id="step-form">
        <label for="phone">Mobile phone number</label>
        <input
          id="phone"
          type="tel"
          aria-invalid="true"
          aria-errormessage="phone-err"
        />
        <span id="phone-err" class="field-error">Enter a valid 10-digit phone number</span>
        <div role="alert" id="banner-alert">Please fix 1 highlighted error before continuing.</div>
        <div role="alert" hidden>Hidden stale alert</div>
      </form>
    `);

    const snap = captureKeyframeDomSnapshot(document);
    expect(snap.alerts).toEqual([
      {
        text: 'Enter a valid 10-digit phone number',
        selector: '#phone',
        forSelector: '#phone',
      },
      {
        text: 'Please fix 1 highlighted error before continuing.',
        selector: '#banner-alert',
        role: 'alert',
      },
    ]);

    const phone = snap.controls.find((c) => c.descriptor.id === 'phone')!;
    expect(phone.ariaInvalid).toBe(true);
    expect(phone.filled).toBe(false);
  });

  it('excludes [data-sr-redact], recorder overlays, and sensitive input values/options', () => {
    mount(`
      <div id="${ANNOTATION_HOST_ID}">
        <div role="dialog" aria-label="Annotation Toolbar">
          <button id="overlay-save">Save Markup</button>
        </div>
      </div>
      <div id="${POINT_ANNOTATION_HOST_ID}">
        <button id="point-cancel">Cancel</button>
      </div>
      <div data-sr-redact>
        <div role="alert">Secret internal token expired: sk_live_999</div>
        <input id="redacted-box" value="top-secret" />
      </div>
      <form>
        <label for="pw">Account password</label>
        <input id="pw" type="password" value="correct-horse-battery-staple" />
        <label for="api-key-select">API Secret Key</label>
        <select id="api-key-select" name="secret_token">
          <option value="sk_123" selected>sk_live_super_secret</option>
        </select>
      </form>
    `);

    const snap = captureKeyframeDomSnapshot(document);
    expect(snap.activeModal).toBeUndefined();
    expect(snap.alerts).toEqual([]);

    const controlIds = snap.controls.map((c) => c.descriptor.id);
    expect(controlIds).toEqual(['pw', 'api-key-select']);

    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain('correct-horse-battery-staple');
    expect(serialized).not.toContain('sk_live_super_secret');
    expect(serialized).not.toContain('sk_live_999');
    expect(serialized).not.toContain('top-secret');

    const pw = snap.controls.find((c) => c.descriptor.id === 'pw')!;
    expect(pw.filled).toBe(true);
    expect(pw.descriptor.text).toBeUndefined();

    const secretSelect = snap.controls.find(
      (c) => c.descriptor.id === 'api-key-select',
    )!;
    expect(secretSelect.options).toBeUndefined();
    expect(secretSelect.descriptor.text).toBeUndefined();
  });

  it('caps controls at MAX_KEYFRAME_CONTROLS and marks truncatedControls', () => {
    const buttons = Array.from(
      { length: MAX_KEYFRAME_CONTROLS + 12 },
      (_, i) => `<button id="b-${i}">Item ${i}</button>`,
    ).join('');
    mount(`<div>${buttons}</div>`);

    const snap = captureKeyframeDomSnapshot(document);
    expect(snap.controls).toHaveLength(MAX_KEYFRAME_CONTROLS);
    expect(snap.truncatedControls).toBe(true);
  });
});
