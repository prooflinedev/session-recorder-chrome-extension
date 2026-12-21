// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from 'vitest';
import {
  buildDescriptor,
  bestSelector,
  visibleText,
  isSensitiveInput,
  nearestHeading,
} from './descriptor';

function frag(html: string): HTMLElement {
  document.body.innerHTML = html;
  return document.body;
}

describe('bestSelector', () => {
  it('prefers id', () => {
    frag('<button id="save me">x</button>');
    const el = document.querySelector('button')!;
    expect(bestSelector(el)).toBe('#save\\ me');
  });

  it('uses data-testid when no id', () => {
    frag('<button data-testid="submit-btn">x</button>');
    const el = document.querySelector('button')!;
    expect(bestSelector(el)).toBe('[data-testid="submit-btn"]');
  });

  it('uses tag.class for the target segment', () => {
    frag('<div class="panel"><button class="btn primary">x</button></div>');
    const el = document.querySelector('button')!;
    expect(bestSelector(el)).toContain('button.btn.primary');
  });

  it('anchors on an ancestor id and builds a path', () => {
    frag('<div id="root"><section><button class="go">x</button></section></div>');
    const el = document.querySelector('button')!;
    const sel = bestSelector(el);
    expect(sel.startsWith('#root')).toBe(true);
    expect(sel.endsWith('button.go')).toBe(true);
    // resolvable
    expect(document.querySelector(sel)).toBe(el);
  });

  it('uses nth-of-type when siblings share a tag and no class', () => {
    frag('<ul><li>a</li><li>b</li><li>c</li></ul>');
    const el = document.querySelectorAll('li')[2]!;
    const sel = bestSelector(el);
    expect(sel).toContain('li:nth-of-type(3)');
    expect(document.querySelector(sel)).toBe(el);
  });
});

describe('visibleText', () => {
  it('collapses whitespace and trims', () => {
    frag('<div>  hello   \n  world  </div>');
    expect(visibleText(document.querySelector('div')!)).toBe('hello world');
  });

  it('caps at the default 80', () => {
    frag(`<div>${'a'.repeat(200)}</div>`);
    expect(visibleText(document.querySelector('div')!).length).toBe(80);
  });

  it('respects a custom cap', () => {
    frag('<div>abcdef</div>');
    expect(visibleText(document.querySelector('div')!, 3)).toBe('abc');
  });

  it('falls back to input value/placeholder', () => {
    frag('<input placeholder="Search here">');
    expect(visibleText(document.querySelector('input')!)).toBe('Search here');
  });

  it('excludes CSS-hidden descendants', () => {
    frag(
      '<button>Account<ul style="display:none"><li>Logout</li><li>Delete</li></ul><span style="visibility:hidden">Ghost</span></button>',
    );
    expect(visibleText(document.querySelector('button')!)).toBe('Account');
  });

  it('keeps text for a rendered element under an aria-hidden ancestor', () => {
    frag('<div aria-hidden="true"><button>Accept cookies</button></div>');
    expect(visibleText(document.querySelector('button')!)).toBe('Accept cookies');
  });

  it('reads through display:contents wrappers when Element.checkVisibility is available', () => {
    // Imitate Chrome: checkVisibility() is false for any element without a
    // box of its own, which includes display:contents wrappers.
    const proto = Element.prototype as unknown as {
      checkVisibility?: (this: Element) => boolean;
    };
    const original = proto.checkVisibility;
    proto.checkVisibility = function (this: Element) {
      for (let cur: Element | null = this; cur; cur = cur.parentElement) {
        const style = getComputedStyle(cur);
        if (style.display === 'none') return false;
        if (cur === this && style.display === 'contents') return false;
        if (style.visibility === 'hidden') return false;
      }
      return true;
    };
    try {
      frag(
        '<button><span style="display:contents"><span>Save</span>' +
          '<span style="display:none">Hidden</span></span></button>',
      );
      expect(visibleText(document.querySelector('button')!)).toBe('Save');
    } finally {
      if (original) proto.checkVisibility = original;
      else delete proto.checkVisibility;
    }
  });

  it('never returns the default value of a sensitive textarea or the options of a sensitive select', () => {
    frag(
      '<textarea name="api_key" placeholder="Paste key">sk_live_textarea</textarea>' +
        '<select name="cc-number"><option>4111 1111 1111 1111</option></select>',
    );
    expect(visibleText(document.querySelector('textarea')!)).toBe('Paste key');
    expect(visibleText(document.querySelector('select')!)).not.toContain('4111');
  });

  it('skips sensitive controls nested inside the element', () => {
    frag(
      '<div role="button">Reveal <span role="combobox" aria-label="one time code">123456</span>' +
        '<textarea name="notes">draft</textarea></div>',
    );
    expect(visibleText(document.querySelector('[role="button"]')!)).toBe('Reveal');
  });

  it('keeps non-sensitive textarea value fallback intact in visibleText', () => {
    frag('<textarea id="bio">Hello world</textarea>');
    expect(visibleText(document.getElementById('bio')!)).toBe('Hello world');
  });
});

describe('isSensitiveInput', () => {
  it('detects type=password', () => {
    frag('<input type="password">');
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(true);
  });

  it('detects sensitive name/autocomplete/placeholder', () => {
    frag('<input name="cc-number"><input autocomplete="cc-csc"><input placeholder="SSN">');
    const inputs = document.querySelectorAll('input');
    expect(isSensitiveInput(inputs[0]!)).toBe(true);
    expect(isSensitiveInput(inputs[1]!)).toBe(true);
    expect(isSensitiveInput(inputs[2]!)).toBe(true);
  });

  it('is false for a plain field', () => {
    frag('<input name="city">');
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(false);
  });

  it.each([
    'name="apiKey"',
    'name="api_key"',
    'name="api-key"',
    'name="apikey"',
    'name="APIKey"',
    'name="key"',
    'name="secretKey"',
    'name="private_key"',
    'name="accessKey"',
    'aria-label="Secret key"',
    'autocomplete="one-time-code"',
    'name="otp"',
    'name="otpCode"',
    'name="pin"',
    'name="pinCode"',
    'name="cvc"',
    'name="mnemonic"',
    'name="seed_phrase"',
    'aria-label="Seed phrase"',
    'name="auth"',
    'name="authCode"',
    'name="authorization"',
    'name="credentials"',
  ])('detects %s', (attrs) => {
    frag(`<input ${attrs}>`);
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(true);
  });

  it('detects a field inside a sensitive wrapping label', () => {
    frag('<label>API key <input name="field1"></label>');
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(true);
  });

  it('detects a field named by a sensitive label[for]', () => {
    frag('<label for="f1">One-time code</label><input id="f1">');
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(true);
  });

  it.each([
    'name="keyword"',
    'name="search_keywords"',
    'name="monkey"',
    'name="keyboard_layout"',
    'name="hotkey"',
    'name="spinner"',
    'name="shipping"',
    'name="opinion"',
    'name="author"',
    'name="authorName"',
    'name="hotpot"',
    'name="random_seed"',
    'aria-label="One time fee"',
    'name="username"',
    'name="email"',
  ])('stays unredacted for %s', (attrs) => {
    frag(`<input ${attrs}>`);
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(false);
  });

  it('stays unredacted inside a plain label', () => {
    frag('<label>Search keywords <input name="q"></label>');
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(false);
  });

  it('detects a non-labelable custom control inside a sensitive wrapping label', () => {
    frag(
      '<label>Card number <div role="listbox"><div role="option">4111 1111 1111 1111</div></div></label>',
    );
    expect(isSensitiveInput(document.querySelector('[role="listbox"]')!)).toBe(true);
  });

  it('detects a custom control named by a sensitive label[for]', () => {
    frag('<label for="c1">One-time code</label><div id="c1" role="combobox"></div>');
    expect(isSensitiveInput(document.querySelector('[role="combobox"]')!)).toBe(true);
  });

  it.each(['listbox', 'combobox', 'textbox', 'spinbutton'])(
    'detects custom ARIA role="%s" inside a sensitive wrapping label',
    (role) => {
      frag(`<label>API Secret Key <div role="${role}">sk_live_wrapped</div></label>`);
      expect(isSensitiveInput(document.querySelector(`[role="${role}"]`)!)).toBe(true);
    },
  );

  it('does not let a non-sensitive aria-labelledby mask a sensitive wrapping label', () => {
    frag(`
      <span id="generic-lbl">Account selector</span>
      <label>
        API Secret Key
        <div id="masked-lb" role="listbox" aria-labelledby="generic-lbl">
          <div role="option">sk_live_masked</div>
        </div>
      </label>
    `);
    expect(isSensitiveInput(document.getElementById('masked-lb')!)).toBe(true);
  });

  it('does not let a non-sensitive label[for] mask a sensitive wrapping label or second label[for]', () => {
    frag(`
      <label for="dual-lb">Primary</label>
      <label>
        Card CVV
        <div id="dual-lb" role="listbox"><div role="option">987</div></div>
      </label>
      <label for="multi-cb">Primary</label>
      <label for="multi-cb">Secret token</label>
      <div id="multi-cb" role="combobox">tok_999</div>
    `);
    expect(isSensitiveInput(document.getElementById('dual-lb')!)).toBe(true);
    expect(isSensitiveInput(document.getElementById('multi-cb')!)).toBe(true);
  });

  it('detects outer sensitive labels across nested <label> elements', () => {
    const outer = document.createElement('label');
    outer.append('API Secret Key ');
    const inner = document.createElement('label');
    inner.append('Primary ');
    const listbox = document.createElement('div');
    listbox.setAttribute('role', 'listbox');
    listbox.innerHTML = '<div role="option">sk_live_nested</div>';
    inner.appendChild(listbox);
    outer.appendChild(inner);

    const outerInp = document.createElement('label');
    outerInp.append('Card CVV ');
    const innerInp = document.createElement('label');
    innerInp.append('Digits ');
    const inp = document.createElement('input');
    inp.type = 'text';
    innerInp.appendChild(inp);
    outerInp.appendChild(innerInp);

    document.body.innerHTML = '';
    document.body.append(outer, outerInp);

    expect(isSensitiveInput(listbox)).toBe(true);
    expect(isSensitiveInput(inp)).toBe(true);
  });

  it('marks child options inside a sensitive ARIA control as sensitive without leaking visibleText', () => {
    frag(`
      <label>
        API Secret Key
        <div id="wrap-lb" role="listbox">
          <div id="wrap-opt" role="option">sk_live_wrap_opt</div>
        </div>
      </label>
      <div id="aria-lb" role="listbox" aria-label="Card number">
        <div id="aria-opt" role="option">4111 1111 1111 1111</div>
      </div>
      <div id="safe-lb" role="listbox" aria-label="Regions">
        <div id="safe-opt" role="option">US East</div>
      </div>
    `);

    const wrapOpt = document.getElementById('wrap-opt')!;
    const ariaOpt = document.getElementById('aria-opt')!;
    const safeOpt = document.getElementById('safe-opt')!;

    expect(isSensitiveInput(wrapOpt)).toBe(true);
    expect(isSensitiveInput(ariaOpt)).toBe(true);
    expect(isSensitiveInput(safeOpt)).toBe(false);
    expect(visibleText(wrapOpt)).toBe('');
    expect(visibleText(ariaOpt)).toBe('');
    expect(visibleText(safeOpt)).toBe('US East');
  });

  it('handles detached nodes and elements missing .closest safely', () => {
    const detachedLabel = document.createElement('label');
    detachedLabel.append('Secret token ');
    const detachedListbox = document.createElement('div');
    detachedListbox.setAttribute('role', 'listbox');
    const detachedOpt = document.createElement('div');
    detachedOpt.setAttribute('role', 'option');
    detachedOpt.textContent = 'tok_detached';
    detachedListbox.appendChild(detachedOpt);
    detachedLabel.appendChild(detachedListbox);

    expect(isSensitiveInput(detachedListbox)).toBe(true);
    expect(isSensitiveInput(detachedOpt)).toBe(true);

    // Strip `.closest` from every node in the detached chain.
    for (const node of [detachedLabel, detachedListbox, detachedOpt]) {
      Object.defineProperty(node, 'closest', { value: undefined, configurable: true });
    }
    expect(isSensitiveInput(detachedListbox)).toBe(true);
    expect(isSensitiveInput(detachedOpt)).toBe(true);

    // Detached explicit label[for] in an unconnected container.
    const container = document.createElement('div');
    container.innerHTML =
      '<label for="det-cb">Access key</label><div id="det-cb" role="combobox">ak_1</div>';
    expect(isSensitiveInput(container.querySelector('#det-cb')!)).toBe(true);

    // Detached orphan with no parent and no `.closest`.
    const orphan = document.createElement('div');
    orphan.setAttribute('role', 'listbox');
    Object.defineProperty(orphan, 'closest', { value: undefined, configurable: true });
    expect(isSensitiveInput(orphan)).toBe(false);
  });

  it('ignores a non-sensitive control value inside a plain wrapping label while keeping hidden sensitive labels', () => {
    frag(`
      <label>
        Travel document
        <div id="travel-lb" role="listbox">
          <div role="option">Boarding pass</div>
          <div id="opt-us" role="option">United States</div>
        </div>
      </label>
      <label>
        <span hidden>API Secret Key</span>
        <div id="sr-lb" role="listbox">
          <div role="option">sk_live_hidden_label</div>
        </div>
      </label>
    `);
    const optUs = document.getElementById('opt-us')!;
    expect(isSensitiveInput(document.getElementById('travel-lb')!)).toBe(false);
    expect(isSensitiveInput(optUs)).toBe(false);
    expect(visibleText(optUs)).toBe('United States');
    expect(isSensitiveInput(document.getElementById('sr-lb')!)).toBe(true);
  });
});

describe('nearestHeading', () => {
  it('finds a preceding heading', () => {
    frag('<section><h2>Billing</h2><div><button>Pay</button></div></section>');
    expect(nearestHeading(document.querySelector('button')!)).toBe('Billing');
  });

  it('uses a legend inside a fieldset', () => {
    frag('<fieldset><legend>Address</legend><input name="street"></fieldset>');
    expect(nearestHeading(document.querySelector('input')!)).toBe('Address');
  });

  it('uses aria-label on a dialog', () => {
    frag('<div role="dialog" aria-label="Confirm delete"><button>OK</button></div>');
    expect(nearestHeading(document.querySelector('button')!)).toBe('Confirm delete');
  });

  it('returns undefined when nothing found', () => {
    frag('<div><span>x</span></div>');
    expect(nearestHeading(document.querySelector('span')!)).toBeUndefined();
  });
});

describe('buildDescriptor', () => {
  it('captures core fields', () => {
    frag('<button id="go" name="action" role="button" aria-label="Go now">Click me</button>');
    const d = buildDescriptor(document.querySelector('button')!);
    expect(d.tag).toBe('button');
    expect(d.id).toBe('go');
    expect(d.name).toBe('action');
    expect(d.role).toBe('button');
    expect(d.ariaLabel).toBe('Go now');
    expect(d.text).toBe('Click me');
    expect(d.selector).toBe('#go');
    expect(d.rect).toBeDefined();
  });

  it('never leaks a sensitive field value into descriptor text', () => {
    frag(
      '<input type="password" id="pw" name="password" placeholder="password" value="hunter2" />',
    );
    const el = document.querySelector('input')!;
    const d = buildDescriptor(el);
    expect(visibleText(el)).not.toContain('hunter2');
    expect(d.text ?? '').not.toContain('hunter2');
    // Placeholder is a safe fallback.
    expect(d.text).toBe('password');
  });

  it('does surface a non-sensitive input value as text', () => {
    frag('<input type="text" id="city" value="London" />');
    expect(visibleText(document.querySelector('input')!)).toBe('London');
  });

  it('reads a hidden aria-labelledby target, as the accessible-name algorithm does', () => {
    frag('<span id="close-lbl" hidden>Close dialog</span><button aria-labelledby="close-lbl">×</button>');
    expect(buildDescriptor(document.querySelector('button')!).ariaLabel).toBe('Close dialog');
  });

  it('excludes redacted descendants and its own content from aria-labelledby text', () => {
    frag(
      '<span id="l1">Workspace <span data-sr-redact>acme-secret</span></span>' +
        '<div id="box" role="combobox" aria-labelledby="l1 box">current-value</div>',
    );
    expect(buildDescriptor(document.getElementById('box')!).ariaLabel).toBe('Workspace');
  });

  it('emits no text or aria-label for an element inside a [data-sr-redact] region', () => {
    frag(
      '<div data-sr-redact><button aria-label="Pay 4111-1111" name="pay">Pay 4111-1111</button></div>',
    );
    const d = buildDescriptor(document.querySelector('button')!);
    expect(d.text).toBeUndefined();
    expect(d.ariaLabel).toBeUndefined();
    expect(d.selector).toBeDefined();
  });
});
