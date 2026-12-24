// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from 'vitest';
import { buildDescriptor, bestSelector, visibleText, nearestHeading } from './descriptor';
import { isSensitiveInput } from './private-fields';
import { isPrivateSuggestion, trackFocus } from './suggestions';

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

it('describes a button of a form with fields called "id" and "matches"', () => {
  document.body.innerHTML = '<main><form><h2>Invoice 7</h2><input type="hidden" name="id" value="7"><input name="matches"><button>Pay</button></form></main>';
  const button = document.querySelector('button')!, form = document.querySelector('form')!;
  // In Chrome, not in jsdom, a form has its fields in place of what every element has.
  for (const name of ['id', 'matches']) Object.defineProperty(form, name, { value: form.querySelector(`[name=${name}]`) });
  expect(bestSelector(button)).toBe('main > form > button');
  expect(nearestHeading(button)).toBe('Invoice 7');
  expect(buildDescriptor(form).id).toBeUndefined();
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
    // Sign-in names: the video covers these, so the text must too.
    'type="email"',
    'name="email"',
    'autocomplete="email"',
    'aria-label="Email"',
    'placeholder="Enter your email..."',
    'name="username"',
    'autocomplete="username"',
    'id="identifier"',
    'name="login"',
  ])('detects %s', (attrs) => {
    frag(`<input ${attrs}>`);
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(true);
  });

  it('detects a field inside a sensitive wrapping label', () => {
    frag('<label>API key <input name="field1"></label>');
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(true);
  });

  it('detects a sign-in handle field named by its label', () => {
    frag('<label for="h">Handle</label><input id="h" role="combobox">');
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(true);
  });

  it('detects payment and bank fields', () => {
    frag('<input name="payment_card"><label>Bank account<input id="b"></label>');
    const inputs = document.querySelectorAll('input');
    expect(isSensitiveInput(inputs[0]!)).toBe(true);
    expect(isSensitiveInput(inputs[1]!)).toBe(true);
  });

  it('detects a field named by a sensitive label[for]', () => {
    frag('<label for="f1">One-time code</label><input id="f1">');
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(true);
  });

  it('hides values of inputs labelled through aria-labelledby', () => {
    frag('<span id="hint">Email address</span><input aria-labelledby="hint" value="private@example.test">');
    const field = document.querySelector('input')!;
    expect(isSensitiveInput(field)).toBe(true);
    expect(JSON.stringify(buildDescriptor(field))).not.toContain('private@example.test');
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
    'name="search"',
    'name="q"',
    'name="title"',
  ])('stays unredacted for %s', (attrs) => {
    frag(`<input ${attrs}>`);
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(false);
  });

  it.each(['name="passengers"', 'name="passenger_count"', 'name="compass"', 'name="discard"', 'name="postcard"', 'name="passage"',
    'name="passenger1FirstName"', 'name="passengercount"', 'name="numpassengers"', 'name="passageiros"', 'aria-label="Tell us what you are passionate about"'])(
    'does not mistake part of an ordinary word for a secret (%s)', (attrs) => {
    frag(`<select ${attrs}></select>`);
    expect(isSensitiveInput(document.querySelector('select')!)).toBe(false);
  });

  it.each(['cardNumber', 'card_number', 'cardnumber', 'cardholder', 'passwd', 'passcode', 'passphrase', 'userpass', 'passport', 'passengerPassword', 'discardedCard', 'intercomPasscode', 'ecomPassword', 'telecomPass', 'postCardNumber', 'POSTCardNumber', 'CARDno', 'txtCARDno', 'CARDholder', 'PASSword'])(
    'still detects %s', (name) => {
    frag(`<input name="${name}">`);
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(true);
  });

  // Somebody else is chosen there: who does a task.
  it('leaves a list of users visible', () => {
    frag('<select name="task[user_id]"><option>Ann</option></select><select name="username"></select><select name="email"></select><select name="cc-exp-month"></select>');
    expect([...document.querySelectorAll('select')].map((list) => isSensitiveInput(list))).toEqual([false, true, true, true]);
  });

  it('judges a label by its own words, not by the choices inside it', () => {
    frag('<label>Preferred contact <select><option>Email</option><option>Phone</option></select></label>');
    expect(isSensitiveInput(document.querySelector('select')!)).toBe(false);
    frag('<label><b>Email</b> <select><option>Work</option></select></label>');
    expect(isSensitiveInput(document.querySelector('select')!)).toBe(true);
  });

  // "Show password" makes an ordinary text field of it. Only its type said what it is.
  it('still knows a password after it was made visible', () => {
    const stop = trackFocus(document);
    frag('<div><label>Password</label><input type="password" value="hunter2"><button>Show</button></div><input id="other">');
    const field = document.querySelector('input')!;
    expect(isSensitiveInput(field)).toBe(true);
    field.type = 'text';
    expect(isSensitiveInput(field)).toBe(true);
    expect(JSON.stringify(buildDescriptor(field))).not.toContain('hunter2');
    expect(isSensitiveInput(document.getElementById('other')!)).toBe(false);
    stop();
  });

  it('knows a password that nobody asked about before it was made visible', async () => {
    const stop = trackFocus(document);
    frag('<input type="Password" value="hunter2">');
    const field = document.querySelector('input')!;
    field.setAttribute('type', 'text');
    await Promise.resolve();
    expect(isSensitiveInput(field)).toBe(true);
    stop();
  });

  it.each([
    // Codes that are sent or made for one sign-in.
    'aria-label="Verification code"', 'aria-label="Security code"', 'placeholder="Confirmation code"', 'placeholder="Enter the 6-digit code"',
    'aria-label="Digit 1"', 'aria-label="Digit 2 of 6"', 'name="totp"', 'name="mfaCode"', 'name="smsCode"', 'name="otc"', 'name="otp1"', 'name="2fa"',
    'placeholder="Recovery code"', 'placeholder="Backup code"', 'placeholder="Authentication code"', 'name="two_factor_code"', 'name="verifyCode"',
    // Sign-in names.
    'name="user"', 'name="userid"', 'name="userId"', 'placeholder="User ID"', 'placeholder="Online ID"', 'placeholder="Customer ID"', 'name="uname"',
    'name="username1"', 'name="loginname"', 'name="useremail"', 'name="emailaddress"', 'name="email1"', 'name="mail"', 'placeholder="E-Mail-Adresse"',
    'placeholder="you@example.com"', 'type="tel"', 'placeholder="Mobile number"', 'aria-label="Phone"', 'autocomplete="tel-national"',
    // Cards and banks.
    'name="ccnum"', 'name="cc_number"', 'name="ccNumber"', 'autocomplete="cc-given-name"', 'autocomplete="cc-exp-month"', 'name="csc"', 'name="cvc2"', 'name="cvn"',
    'placeholder="MM / YY"', 'placeholder="IBAN"', 'placeholder="Account number"', 'placeholder="Routing number"', 'name="accountNo"', 'placeholder="UPI ID"',
    'placeholder="1234 1234 1234 1234"', 'placeholder="Sort code"', 'name="taxId"', 'placeholder="Social security number"', 'name="userSSN"', 'name="ssn"', 'placeholder="Aadhaar number"',
    // Passwords by other names.
    'name="pwd"', 'name="txtPwd"', 'name="userpwd"', 'name="senha"', 'name="mdp"', 'placeholder="Contraseña"',
    // Other languages, and more names of the same things.
    'placeholder="Benutzername"', 'placeholder="Usuario"', 'placeholder="Usuário"', 'placeholder="Identifiant"', 'placeholder="Nom d’utilisateur"', 'placeholder="Nome utente"',
    'placeholder="Gebruikersnaam"', 'placeholder="Correo electrónico"', 'placeholder="Adresse mail"', 'placeholder="Telefonnummer"', 'placeholder="Teléfono"', 'placeholder="Kontonummer"',
    'placeholder="BIC / SWIFT"', 'placeholder="Account holder"', 'name="ccv"', 'name="acct"', 'name="ssNumber"', 'name="ssNo"', 'name="SSNumber"',
  ])('detects a usual name for something private (%s)', (attrs) => {
    frag(`<input ${attrs}>`);
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(true);
  });

  it.each([
    // Private words inside other words.
    'name="businessName"', 'name="className"', 'name="processName"', 'name="accessNumber"', 'name="addressName"', 'name="witnessName"', 'name="acc-name"',
    'name="cardinality"', 'name="cardiology"', 'name="wildcard"', 'name="passingScore"', 'name="secretary"', 'name="max_tokens"', 'placeholder="Max tokens"',
    // Cards that are not for paying.
    'name="cardTitle"', 'name="cards[0][title]"', 'placeholder="Enter a title for this card…"', 'placeholder="Search cards"',
    'placeholder="Search, press the / key"', 'placeholder="Voice mail"', 'name="voicemail"', 'placeholder="Assign users"', 'name="userAgent"',
    'placeholder="Promo code"', 'placeholder="Zip code"', 'name="countryCode"', 'placeholder="MM/DD/YYYY"', 'placeholder="Expiry date"', 'placeholder="Account name"',
    'placeholder="Phone model"', 'placeholder="2 digits after the comma"', 'placeholder="Swift version"', 'name="acctType"',
  ])('does not take an ordinary field for a private one (%s)', (attrs) => {
    frag(`<input ${attrs}>`);
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(false);
  });

  it.each([
    '<input type="submit" name="login" value="Log in">', '<input type="button" id="login-button">', '<label><input type="checkbox"> Show password</label>',
    '<label><input type="checkbox" name="remember_login"> Remember my login</label>', '<label><input type="radio" name="payment"> Credit card</label>',
    '<input type="range" aria-label="Max token length">', '<label>Card design <input type="file"></label>', '<input type="color" name="card">',
  ])('leaves a control visible that nobody types in (%s)', (html) => {
    frag(html);
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(false);
  });

  // Many forms only write the name of a field next to it.
  it.each([
    '<div><label>Username</label><input type="text"></div>',
    '<div><label>Username</label><div class="box"><div><input type="text" placeholder="Type here"></div></div></div>',
    '<div><input type="text"><label>Username</label></div>',
    '<table><tr><td>Login:</td><td><input></td></tr></table>',
    '<p>User name: <input></p>',
    '<dl><dt>Card number</dt><dd><input></dd></dl>',
    '<div><label>Username</label><div><svg></svg><input></div></div>',
    '<div><label>Username</label><small>At least 3 characters</small><input></div>',
    '<label for="nowhere">Username</label><input>',
  ])('reads the name that is written beside a field (%s)', (html) => {
    frag(html);
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(true);
  });

  it.each([
    '<h2>Email settings</h2><input name="q">',
    '<div><label>Username</label><input type="text" name="u"></div><div><div>City</div><input id="field"></div>',
    '<div><label>Email</label><input type="text"><input id="field" placeholder="Subject"></div>',
    '<label>Email</label><p>We write to you about your order. Please read all of it before you go on to the next step.</p><input id="field">',
    '<div>Your email</div><label for="field">City</label><input id="field">',
    '<nav><a href="#">Login</a><input id="field"></nav>', '<nav><button>Login</button><input id="field"></nav>',
    '<nav>Login <input type="search" id="field"></nav>', '<nav>Login <input placeholder="Search…" id="field"></nav>',
    '<label><input type="checkbox"> Remember my login</label><input id="field">',
    '<label for="other">Email</label><select id="other"></select><input id="field">',
    '<div><input id="field"><label>Email</label><input></div>',
  ])('does not take the name of something else (%s)', (html) => {
    frag(html);
    expect(isSensitiveInput(document.getElementById('field') ?? document.querySelector('input')!)).toBe(false);
  });

  it('reads the name beside a component with a field in it', () => {
    frag('<label>Username</label><x-field></x-field>');
    const root = document.querySelector('x-field')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<input>';
    expect(isSensitiveInput(root.querySelector('input')!)).toBe(true);
  });

  it('does not take the full name for a sign-in name when the form asks for an email too', () => {
    frag('<form><input type="email"><input id="name"><input type="password"></form>');
    expect(isSensitiveInput(document.getElementById('name')!)).toBe(false);
  });

  it('takes the field before a password for the sign-in name', () => {
    frag(`<form><input id="company"><div><input id="name"></div><input type="checkbox"><p>Forgot it?</p><div><input type="password"></div><input id="after"></form>
      <textarea id="bio"></textarea><input id="far">${'<p></p>'.repeat(80)}<input type="password">`);
    const judged = Object.fromEntries(['company', 'name', 'after', 'bio', 'far'].map((id) => [id, isSensitiveInput(document.getElementById(id)!)]));
    expect(judged).toEqual({ company: false, name: true, after: false, bio: false, far: false });
    document.querySelector('input[type=password]')!.setAttribute('type', 'text');
    expect(isSensitiveInput(document.getElementById('name')!)).toBe(true);
  });

  it('knows a row of boxes for one character each as a code', () => {
    const boxes = (count: number, wrap = false) => Array.from({ length: count }, () => (wrap ? '<div><input maxlength="1"></div>' : '<input maxlength="1">')).join('');
    for (const html of [`<div>${boxes(6)}</div>`, `<div>${boxes(4, true)}</div>`]) {
      frag(html);
      expect([...document.querySelectorAll('input')].map((box) => isSensitiveInput(box)), html).not.toContain(false);
    }
    // One initial, or a crossword.
    for (const html of [`<div>${boxes(1)}</div>`, `<div>${boxes(60)}</div>`]) {
      frag(html);
      expect([...document.querySelectorAll('input')].map((box) => isSensitiveInput(box)), html).not.toContain(true);
    }
  });

  it('stays unredacted inside a plain label', () => {
    frag('<label>Search keywords <input name="q"></label>');
    expect(isSensitiveInput(document.querySelector('input')!)).toBe(false);
  });
});

// A private box's suggestion list repeats what was typed, and the choice is
// usually the person's own name, so the list is as private as the box.
describe('isPrivateSuggestion', () => {
  const handleBox = (controls = 'aria-controls="s2"') =>
    `<label for="identifier">Handle</label>
     <input id="identifier" role="combobox" aria-autocomplete="list" autocomplete="username" ${controls}>`;

  it('detects an option in the list a private box controls', () => {
    frag(`${handleBox()}<div id="s2" role="listbox"><div id="o1" role="option"><span>dddawn.tngl.sh</span></div></div>`);
    expect(isPrivateSuggestion(document.querySelector('span')!)).toBe(true);
    expect(isPrivateSuggestion(document.getElementById('s2')!)).toBe(true);
  });

  it('detects a list the private box owns or names as its datalist', () => {
    frag(`${handleBox('aria-owns="s3"')}<ul id="s3"><li>a</li></ul><input type="email" list="d1"><datalist id="d1"><option>b</option></datalist>`);
    expect(isPrivateSuggestion(document.querySelector('li')!)).toBe(true);
    expect(isPrivateSuggestion(document.querySelector('datalist option')!)).toBe(true);
  });

  it('detects the list holding the private box\'s active option', () => {
    frag(`${handleBox('aria-activedescendant="o1"')}<div role="listbox"><div id="o1" role="option">x</div><div role="option" id="o2">y</div></div>`);
    expect(isPrivateSuggestion(document.getElementById('o2')!)).toBe(true);
  });

  it('detects an unlinked list that is open while a private box has focus', () => {
    frag(`${handleBox('')}<div role="listbox"><div role="option">dddawn.tngl.sh</div></div>`);
    (document.getElementById('identifier') as HTMLInputElement).focus();
    expect(isPrivateSuggestion(document.querySelector('[role=option]')!)).toBe(true);
  });

  // Pressing the mouse on an option moves focus out of the box before the click.
  it.each([
    ['a focusable option', 'tabindex="-1"', () => document.querySelector<HTMLElement>('[role=option]')!.focus()],
    ['an option that cannot take focus', '', () => document.querySelector('input')!.blur()],
  ])('keeps an unlinked list private while %s is clicked', (_name, attrs, press) => {
    const stop = trackFocus(document);
    frag(`<input type="email"><ul role="listbox"><li role="option" ${attrs}>jane@x.com</li></ul>`);
    document.querySelector('input')!.focus();
    press();
    expect(isPrivateSuggestion(document.querySelector('li')!)).toBe(true);
    stop();
  });

  // Chrome focuses the nearest focusable parent of the pressed option.
  it.each([
    ['around the box and the list', '<div id="wrap" tabindex="-1"><input type="email"><ul role="listbox"><li>jane@x.com</li></ul></div>'],
    ['around the list only', '<input type="email"><div id="wrap" tabindex="-1"><ul role="listbox"><li>jane@x.com</li></ul></div>'],
    ['around the box only', '<div id="wrap" tabindex="-1"><input type="email"></div><ul role="listbox"><li>jane@x.com</li></ul>'],
  ])('keeps the list private when the press focuses a dialog %s', (_name, html) => {
    const stop = trackFocus(document);
    frag(html);
    document.querySelector('input')!.focus();
    for (let press = 0; press < 2; press++) {
      document.querySelector('li')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      document.querySelector<HTMLElement>('#wrap')!.focus();
      expect(isPrivateSuggestion(document.querySelector('li')!)).toBe(true);
    }
    stop();
  });

  it('keeps the list private when focus moved between boxes of one component', () => {
    const stop = trackFocus(document);
    frag('<x-form></x-form>');
    const root = document.querySelector('x-form')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<input name="city"><input type="email"><ul role="listbox"><li tabindex="-1">jane@x.com</li></ul>';
    root.querySelector<HTMLElement>('[name=city]')!.focus();
    // Chrome does not tell the document about focus moves inside a component.
    const quiet = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener('focusin', quiet, true);
    root.querySelector<HTMLElement>('[type=email]')!.focus();
    const option = root.querySelector('li')!;
    option.dispatchEvent(new Event('pointerdown', { bubbles: true, composed: true }));
    option.focus();
    window.removeEventListener('focusin', quiet, true);
    expect(isPrivateSuggestion(option)).toBe(true);
    stop();
  });

  it('shows a public list opened after the private box was left', () => {
    const stop = trackFocus(document);
    frag('<input type="email"><input name="q"><ul role="listbox"><li role="option" tabindex="-1">checkout bug</li></ul>');
    document.querySelector('input')!.focus();
    document.querySelector<HTMLElement>('[name=q]')!.focus();
    document.querySelector('li')!.focus();
    expect(isPrivateSuggestion(document.querySelector('li')!)).toBe(false);
    stop();
  });

  it('leaves the suggestions of an ordinary search box visible', () => {
    frag('<input name="q" role="combobox" aria-controls="s9"><div id="s9" role="listbox"><div role="option">checkout bug</div></div>');
    (document.querySelector('input') as HTMLInputElement).focus();
    expect(isPrivateSuggestion(document.querySelector('[role=option]')!)).toBe(false);
  });

  it('leaves ordinary page content visible', () => {
    frag(`${handleBox()}<div id="s2" role="listbox"></div><p>Hello</p>`);
    expect(isPrivateSuggestion(document.querySelector('p')!)).toBe(false);
  });

  it('never puts a private suggestion into a descriptor', () => {
    frag(`${handleBox()}<div id="s2" role="listbox"><div id="c12-1" role="option" aria-label="dddawn.tngl.sh"><span>dddawn.tngl.sh</span></div></div>`);
    const d = buildDescriptor(document.querySelector('span')!);
    expect(JSON.stringify(d)).not.toContain('dddawn');
    expect(d.text).toBe('«redacted»');
    const option = buildDescriptor(document.getElementById('c12-1')!);
    expect(JSON.stringify(option)).not.toContain('dddawn');
  });

  it('omits attributes and selectors that repeat a private suggestion', () => {
    frag(`${handleBox()}<ul id="s2"><li id="opt-privateUser" name="privateUser" role="option"><span class="privateUser">privateUser</span></li></ul>`);
    for (const el of document.querySelectorAll('li, span')) {
      expect(JSON.stringify(buildDescriptor(el))).not.toContain('privateUser');
    }
  });

  it('recognizes a linked list in a shadow root even after the field loses focus', () => {
    frag('<div></div>');
    const root = document.querySelector('div')!.attachShadow({ mode: 'open' });
    root.innerHTML = `${handleBox()}<ul id="s2"><li>privateUser</li></ul>`;
    expect(isPrivateSuggestion(root.querySelector('li')!)).toBe(true);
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

  it('never leaks a typed email into descriptor text', () => {
    frag('<input name="email" aria-label="Email" placeholder="Enter your email..." value="late@example.com" />');
    const d = buildDescriptor(document.querySelector('input')!);
    expect(JSON.stringify(d)).not.toContain('late@example.com');
  });

  it.each([
    '<textarea name="email">privateUser</textarea>',
    '<select name="username"><option>privateUser</option></select>',
    '<div contenteditable aria-label="Username"><span>privateUser</span></div>',
    '<div contenteditable="false" aria-label="Password"><span>privateUser</span></div>',
    '<input name="cards[0][number]" value="privateUser">',
    '<input name="cc-pan" value="privateUser">',
    '<section data-sr-redact><span id="privateUser">privateUser</span></section>',
    '<input type="email" aria-controls="opts"><ul id="opts"><li>privateUser</li></ul>',
  ])('excludes private text when describing a control, its children or its wrapper (%s)', html => {
    frag(`<article>${html}</article>`);
    for (const el of document.body.querySelectorAll('*')) {
      expect(JSON.stringify(buildDescriptor(el))).not.toContain('privateUser');
      expect(visibleText(el)).not.toContain('privateUser');
    }
  });

  it('still says which control or container held the private text', () => {
    frag('<form id="signup" class="card"><select id="who" name="username"><option>privateUser</option></select></form>');
    const field = buildDescriptor(document.querySelector('select')!);
    expect(field).toMatchObject({ id: 'who', name: 'username', selector: '#who', text: '«redacted»' });
    expect(buildDescriptor(document.querySelector('form')!)).toMatchObject({ id: 'signup', selector: '#signup', text: '«redacted»' });
    expect(buildDescriptor(document.querySelector('option')!)).not.toHaveProperty('selector');
  });

  it('keeps a private label out of an otherwise ordinary button descriptor', () => {
    frag('<span data-sr-redact id="label">privateUser</span><button aria-labelledby="label">View</button>');
    const descriptor = buildDescriptor(document.querySelector('button')!);
    expect(descriptor.text).toBe('View');
    expect(JSON.stringify(descriptor)).not.toContain('privateUser');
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
});
