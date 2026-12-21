// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ANNOTATION_HOST_ID,
  POINT_ANNOTATION_HOST_ID,
} from '@/lib/dom/overlay';
import { isSensitiveInput } from './descriptor';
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

  it('strips [data-sr-redact] and overlay descendants across the entire captured tree', () => {
    mount(`
      <div id="checkout-modal" role="dialog" aria-modal="true">
        <h2 data-sr-redact>Secret Internal Heading: SECRET_MODAL_HEADING_1</h2>
        <h3>Billing Details <span data-sr-redact>SECRET_MODAL_HEADING_2</span></h3>

        <div role="alert" id="mixed-alert">
          Payment failed for account <span data-sr-redact>SECRET_ALERT_ACCT</span>
          <span id="${ANNOTATION_HOST_ID}">OVERLAY_ALERT_TEXT</span>.
        </div>

        <span id="err-msg">
          Invalid code <strong data-sr-redact>SECRET_ERR_REF</strong>
          <em id="${POINT_ANNOTATION_HOST_ID}">OVERLAY_ERR_TEXT</em>
        </span>
        <span id="lbl-ref">
          Workspace <span data-sr-redact>SECRET_LABELLED_BY</span>
        </span>

        <h4 data-sr-redact>SECRET_PRECEDING_HEADING</h4>
        <h4>Section <span data-sr-redact>SECRET_INLINE_HEADING</span></h4>

        <label for="explicit-inp">
          Account Name <span data-sr-redact>SECRET_EXPLICIT_LABEL</span>
        </label>
        <input
          id="explicit-inp"
          type="text"
          aria-invalid="true"
          aria-errormessage="err-msg"
          aria-labelledby="lbl-ref"
        />

        <fieldset>
          <legend>Group <span data-sr-redact>SECRET_LEGEND</span></legend>
          <label>
            Contact Email <span data-sr-redact>SECRET_WRAP_LABEL</span>
            <span id="${ANNOTATION_HOST_ID}">OVERLAY_WRAP_LABEL</span>
            <input id="wrapped-inp" type="text" />
          </label>
        </fieldset>

        <button id="mixed-btn">
          Continue <span data-sr-redact>SECRET_BTN_TEXT</span>
          <span id="${POINT_ANNOTATION_HOST_ID}">OVERLAY_BTN_TEXT</span>
        </button>

        <select id="plan-select">
          <option value="pro" selected>Pro Plan</option>
          <option value="secret-opt" data-sr-redact>SECRET_OPTION_NODE</option>
          <option value="enterprise">Enterprise</option>
        </select>

        <div id="role-list" role="listbox" aria-label="Regions">
          <div role="option">US East <span data-sr-redact>SECRET_LIST_OPT_INLINE</span></div>
          <div role="option" data-sr-redact>SECRET_LIST_OPT_NODE</div>
          <div role="option">EU West <span id="${ANNOTATION_HOST_ID}">OVERLAY_LIST_OPT</span></div>
        </div>
      </div>
    `);

    const snap = captureKeyframeDomSnapshot(document);
    const serialized = JSON.stringify(snap);

    for (const secret of [
      'SECRET_MODAL_HEADING_1',
      'SECRET_MODAL_HEADING_2',
      'SECRET_ALERT_ACCT',
      'OVERLAY_ALERT_TEXT',
      'SECRET_ERR_REF',
      'OVERLAY_ERR_TEXT',
      'SECRET_LABELLED_BY',
      'SECRET_PRECEDING_HEADING',
      'SECRET_INLINE_HEADING',
      'SECRET_EXPLICIT_LABEL',
      'SECRET_LEGEND',
      'SECRET_WRAP_LABEL',
      'OVERLAY_WRAP_LABEL',
      'SECRET_BTN_TEXT',
      'OVERLAY_BTN_TEXT',
      'SECRET_OPTION_NODE',
      'SECRET_LIST_OPT_INLINE',
      'SECRET_LIST_OPT_NODE',
      'OVERLAY_LIST_OPT',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    expect(snap.activeModal?.heading).toBe('Billing Details');
    expect(snap.alerts).toEqual([
      {
        text: 'Payment failed for account .',
        selector: '#mixed-alert',
        role: 'alert',
      },
      {
        text: 'Invalid code',
        selector: '#explicit-inp',
        forSelector: '#explicit-inp',
      },
    ]);

    const explicitInp = snap.controls.find((c) => c.descriptor.id === 'explicit-inp')!;
    expect(explicitInp.label).toBe('Account Name');
    expect(explicitInp.heading).toBe('Section');
    expect(explicitInp.descriptor.ariaLabel).toBe('Workspace');

    const wrappedInp = snap.controls.find((c) => c.descriptor.id === 'wrapped-inp')!;
    expect(wrappedInp.label).toBe('Contact Email');
    expect(wrappedInp.heading).toBe('Group');

    const mixedBtn = snap.controls.find((c) => c.descriptor.id === 'mixed-btn')!;
    expect(mixedBtn.descriptor.text).toBe('Continue');

    const planSelect = snap.controls.find((c) => c.descriptor.id === 'plan-select')!;
    expect(planSelect.options).toEqual(['Pro Plan', 'Enterprise']);

    const roleList = snap.controls.find((c) => c.descriptor.id === 'role-list')!;
    expect(roleList.options).toEqual(['US East', 'EU West']);
    expect(roleList.descriptor.text).toBe('US East EU West');
  });

  it('strips descriptor.text and options from sensitive custom controls', () => {
    mount(`
      <form>
        <div id="secret-listbox" role="listbox" aria-label="API Secret Keys">
          <div role="option" aria-selected="true">sk_live_custom_listbox_1</div>
          <div role="option">sk_live_custom_listbox_2</div>
        </div>

        <label for="token-combo">Access Token</label>
        <div id="token-combo" role="combobox" aria-expanded="false">
          <span>ghp_super_secret_combo_token</span>
        </div>

        <span id="cvv-heading">Card CVV</span>
        <div id="cvv-widget" role="combobox" aria-labelledby="cvv-heading">
          <span>9876</span>
        </div>
      </form>
    `);

    const snap = captureKeyframeDomSnapshot(document);
    const serialized = JSON.stringify(snap);

    expect(serialized).not.toContain('sk_live_custom_listbox_1');
    expect(serialized).not.toContain('sk_live_custom_listbox_2');
    expect(serialized).not.toContain('ghp_super_secret_combo_token');
    expect(serialized).not.toContain('9876');

    const listbox = snap.controls.find((c) => c.descriptor.id === 'secret-listbox')!;
    expect(listbox.descriptor.text).toBeUndefined();
    expect(listbox.options).toBeUndefined();

    const combo = snap.controls.find((c) => c.descriptor.id === 'token-combo')!;
    expect(combo.descriptor.text).toBeUndefined();
    expect(combo.options).toBeUndefined();

    const cvv = snap.controls.find((c) => c.descriptor.id === 'cvv-widget')!;
    expect(cvv.descriptor.text).toBeUndefined();
    expect(cvv.options).toBeUndefined();
  });
});

describe('captureKeyframeDomSnapshot — sensitive control content in labels and text regions', () => {
  const SECRET = 'SECRET-4111';

  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('treats a custom control wrapped in a sensitive <label> as sensitive', () => {
    mount(`
      <label>Card number
        <div id="acct-list" role="listbox">
          <div role="option">4111 1111 1111 1111</div>
          <div role="option">5500 0000 0000 0004</div>
        </div>
      </label>
    `);

    const snap = captureKeyframeDomSnapshot(document);
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain('4111 1111');
    expect(serialized).not.toContain('5500 0000');

    const list = snap.controls.find((c) => c.descriptor.id === 'acct-list')!;
    expect(list.descriptor.text).toBeUndefined();
    expect(list.options).toBeUndefined();
    expect(list.label).toBe('Card number');
  });

  it('never surfaces a control value through a self-referencing aria-labelledby', () => {
    mount(`
      <span id="pin-lbl">PIN</span>
      <div role="combobox" id="pin-box" tabindex="0" aria-labelledby="pin-lbl pin-box">${SECRET}-a</div>
      <span id="k-lbl">API key</span>
      <textarea id="api-key" aria-labelledby="k-lbl api-key" readonly>${SECRET}-b</textarea>
      <span id="c-lbl">Saved card</span>
      <select id="card-select" aria-labelledby="c-lbl card-select">
        <option>Visa ${SECRET}-c</option>
      </select>
    `);

    const snap = captureKeyframeDomSnapshot(document);
    expect(JSON.stringify(snap)).not.toContain(SECRET);

    const byId = (id: string) => snap.controls.find((c) => c.descriptor.id === id)!;
    expect(byId('pin-box').descriptor.ariaLabel).toBe('PIN');
    expect(byId('pin-box').descriptor.text).toBeUndefined();
    expect(byId('api-key').descriptor.ariaLabel).toBe('API key');
    expect(byId('card-select').descriptor.ariaLabel).toBe('Saved card');
  });

  it('never surfaces a custom control value through its wrapping <label> or invalid-field alert', () => {
    mount(`
      <label>PIN <div id="pin-combo" role="combobox" tabindex="0" aria-label="PIN" aria-invalid="true">${SECRET}-a</div></label>
      <label>Card
        <div role="listbox" id="acct-picker"><div role="option">Visa ${SECRET}-b</div></div>
      </label>
      <label>Country <div id="country" role="combobox" tabindex="0">United States</div></label>
    `);

    const snap = captureKeyframeDomSnapshot(document);
    expect(JSON.stringify(snap)).not.toContain(SECRET);

    const byId = (id: string) => snap.controls.find((c) => c.descriptor.id === id)!;
    expect(byId('pin-combo').label).toBe('PIN');
    expect(byId('acct-picker').label).toBe('Card');
    expect(byId('acct-picker').options).toBeUndefined();
    // Non-sensitive widgets keep their text, but the label is the label only.
    expect(byId('country').label).toBe('Country');
    expect(byId('country').descriptor.text).toBe('United States');
    expect(snap.alerts).toEqual([
      {
        text: 'PIN',
        selector: '#pin-combo',
        role: 'combobox',
        forSelector: '#pin-combo',
      },
    ]);
  });

  it('skips sensitive controls nested inside alerts, error regions, and other controls', () => {
    mount(`
      <div role="alert" id="key-alert">New key created: <textarea name="api_key" readonly>${SECRET}-a</textarea></div>
      <input id="email" aria-invalid="true" aria-describedby="err" />
      <div id="err">Choose card <select name="cc-number"><option>${SECRET}-b</option></select></div>
      <div role="button" id="reveal" tabindex="0">Reveal
        <span role="combobox" aria-label="one time code">${SECRET}-c</span>
      </div>
    `);

    const snap = captureKeyframeDomSnapshot(document);
    expect(JSON.stringify(snap)).not.toContain(SECRET);
    expect(snap.alerts).toEqual([
      { text: 'New key created:', selector: '#key-alert', role: 'alert' },
      { text: 'Choose card', selector: '#email', forSelector: '#email' },
    ]);

    const reveal = snap.controls.find((c) => c.descriptor.id === 'reveal')!;
    expect(reveal.descriptor.text).toBe('Reveal');
  });

  it('excludes CSS-hidden descendants from alert text', () => {
    mount(`
      <div role="alert" id="pay-alert">Payment failed<span style="display:none">${SECRET}-a</span><span style="visibility:hidden">${SECRET}-b</span></div>
    `);

    const snap = captureKeyframeDomSnapshot(document);
    expect(JSON.stringify(snap)).not.toContain(SECRET);
    expect(snap.alerts).toEqual([
      { text: 'Payment failed', selector: '#pay-alert', role: 'alert' },
    ]);
  });

  it('redacts sensitive wrapping <label> custom controls even when a non-sensitive aria-labelledby is set', () => {
    mount(`
      <span id="safe-heading">Account options</span>
      <label>
        API Secret Key
        <div id="masked-listbox" role="listbox" aria-labelledby="safe-heading">
          <div role="option" aria-selected="true">${SECRET}-lb-1</div>
          <div role="option">${SECRET}-lb-2</div>
        </div>
      </label>
      <label>
        Access Token
        <div id="masked-combo" role="combobox" aria-labelledby="safe-heading">
          <span>${SECRET}-cb</span>
        </div>
      </label>
      <label>
        Private Key
        <div id="wrapped-textbox" role="textbox" aria-labelledby="safe-heading">${SECRET}-tb</div>
      </label>
      <label>
        Card CVV
        <div id="wrapped-spin" role="spinbutton" aria-labelledby="safe-heading">${SECRET}-sp</div>
      </label>
    `);

    for (const id of [
      'masked-listbox',
      'masked-combo',
      'wrapped-textbox',
      'wrapped-spin',
    ]) {
      expect(isSensitiveInput(document.getElementById(id)!)).toBe(true);
    }

    const snap = captureKeyframeDomSnapshot(document);
    expect(JSON.stringify(snap)).not.toContain(SECRET);

    for (const id of [
      'masked-listbox',
      'masked-combo',
      'wrapped-textbox',
      'wrapped-spin',
    ]) {
      const ctrl = snap.controls.find((c) => c.descriptor.id === id)!;
      expect(ctrl).toBeDefined();
      expect(ctrl.descriptor.text).toBeUndefined();
      expect(ctrl.options).toBeUndefined();
    }
  });

  it('redacts custom controls inside nested <label> elements and self-referencing aria-describedby alerts', () => {
    const outer = document.createElement('label');
    outer.append('API Secret Key ');
    const inner = document.createElement('label');
    inner.append('Primary ');
    const list = document.createElement('div');
    list.id = 'nested-slot-list';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-invalid', 'true');
    list.setAttribute('aria-describedby', 'nested-slot-list');
    list.innerHTML = `<div role="option">${SECRET}-nested</div>`;
    inner.appendChild(list);
    outer.appendChild(inner);

    document.body.innerHTML = '';
    document.body.appendChild(outer);

    expect(isSensitiveInput(list)).toBe(true);
    const snap = captureKeyframeDomSnapshot(document);
    expect(JSON.stringify(snap)).not.toContain(SECRET);

    const ctrl = snap.controls.find((c) => c.descriptor.id === 'nested-slot-list')!;
    expect(ctrl).toBeDefined();
    expect(ctrl.descriptor.text).toBeUndefined();
    expect(ctrl.options).toBeUndefined();
    expect(snap.alerts).toEqual([
      {
        text: 'Primary',
        selector: '#nested-slot-list',
        role: 'listbox',
        forSelector: '#nested-slot-list',
      },
    ]);
  });

  it('skips CSS-hidden or sensitive-control roots referenced by aria-errormessage, aria-describedby, or aria-labelledby', () => {
    mount(`
      <span id="css-hidden-err" style="display:none">${SECRET}-css-root</span>
      <div style="display:none"><span id="css-hidden-nested">${SECRET}-css-ancestor</span></div>
      <div id="other-secret" role="textbox" aria-label="API Secret Key">${SECRET}-other-ctrl</div>
      <input id="f1" aria-invalid="true" aria-errormessage="css-hidden-err" />
      <input id="f2" aria-invalid="true" aria-describedby="css-hidden-nested" />
      <input id="f3" aria-invalid="true" aria-describedby="other-secret" aria-labelledby="other-secret" />
    `);

    const snap = captureKeyframeDomSnapshot(document);
    expect(JSON.stringify(snap)).not.toContain(SECRET);
    expect(snap.alerts).toEqual([
      { text: 'Invalid field', selector: '#f1', forSelector: '#f1' },
      { text: 'Invalid field', selector: '#f2', forSelector: '#f2' },
      { text: 'Invalid field', selector: '#f3', forSelector: '#f3' },
    ]);
    const f3 = snap.controls.find((c) => c.descriptor.id === 'f3')!;
    expect(f3.descriptor.ariaLabel).toBeUndefined();
  });
});
