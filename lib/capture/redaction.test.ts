/**
 * Unit tests for the pure redaction primitives.
 */

import { describe, expect, it } from 'vitest';
import type { NetHeader, RedactionRules } from '@/lib/session/types';
import {
  DEFAULT_HEADER_BLOCKLIST,
  DEFAULT_KEY_PATTERN,
  REDACTED,
  buildKeyMatcher,
  redactBody,
  redactHeaders,
  redactText,
  redactUrl,
  redactUrlsInText,
} from './redaction';

const EMPTY_RULES: RedactionRules = {
  headerNames: [],
  bodyKeyPatterns: [],
  urlParamPatterns: [],
};

function rules(over: Partial<RedactionRules>): RedactionRules {
  return { ...EMPTY_RULES, ...over };
}

describe('constants', () => {
  it('exposes the exact redaction marker', () => {
    expect(REDACTED).toBe('«redacted»');
  });

  it('default header blocklist is lowercased and complete', () => {
    expect(DEFAULT_HEADER_BLOCKLIST).toEqual([
      'authorization',
      'cookie',
      'set-cookie',
      'x-api-key',
      'x-auth-token',
      'proxy-authorization',
      'www-authenticate',
    ]);
    for (const h of DEFAULT_HEADER_BLOCKLIST) {
      expect(h).toBe(h.toLowerCase());
    }
  });

  it('default key pattern matches known sensitive keys and is case-insensitive', () => {
    for (const k of [
      'token',
      'secret',
      'password',
      'passwd',
      'api-key',
      'api_key',
      'apikey',
      'session',
      'auth',
      'credential',
      'bearer',
      'ACCESS_TOKEN',
      'X-Api-Key',
    ]) {
      expect(DEFAULT_KEY_PATTERN.test(k)).toBe(true);
    }
    for (const k of ['username', 'email', 'count', 'color']) {
      expect(DEFAULT_KEY_PATTERN.test(k)).toBe(false);
    }
  });
});

describe('redactUrlsInText', () => {
  it('redacts each URL in diagnostic text using default and custom rules', () => {
    const input = 'Fetch at "https://api.test/data?token=secret&page=2" failed; retry wss://api.test/socket?ticket=private&mode=live';
    expect(redactUrlsInText(input, rules({ urlParamPatterns: ['ticket'] }))).toBe(
      `Fetch at "https://api.test/data?token=${REDACTED}&page=2" failed; retry wss://api.test/socket?ticket=${REDACTED}&mode=live`,
    );
  });

  it('preserves ordinary diagnostics and non-sensitive URL parameters', () => {
    const input = 'Load failed at https://example.test/app.js?page=2#section';
    expect(redactUrlsInText(input, EMPTY_RULES)).toBe(input);
  });

  it('preserves text stack coordinates while redacting the whole query value', () => {
    const input = [
      '    at load (https://api.test/app.js?token=secret):123:456:5:9)',
      '    at https://api.test/app.js?ticket=private:12:34',
      '    at next (https://api.test/app.js?page=2:7:8)\r',
    ].join('\n');
    expect(redactUrlsInText(input, rules({ urlParamPatterns: ['ticket'] }))).toBe([
      `    at load (https://api.test/app.js?token=${REDACTED}:5:9)`,
      `    at https://api.test/app.js?ticket=${REDACTED}:12:34`,
      '    at next (https://api.test/app.js?page=2:7:8)\r',
    ].join('\n'));
  });

  it('does not treat punctuation in an ordinary URL value as a stack location', () => {
    expect(redactUrlsInText(
      'Request failed at https://api.test/app.js?token=secret):123:456',
      EMPTY_RULES,
    )).toBe(`Request failed at https://api.test/app.js?token=${REDACTED}`);
  });
});

describe('buildKeyMatcher', () => {
  it('matches defaults', () => {
    const m = buildKeyMatcher(EMPTY_RULES);
    expect(m('authToken')).toBe(true);
    expect(m('nickname')).toBe(false);
  });

  it('honors custom body key patterns (case-insensitive)', () => {
    const m = buildKeyMatcher(rules({ bodyKeyPatterns: ['ssn', 'pin'] }));
    expect(m('SSN')).toBe(true);
    expect(m('user_pin')).toBe(true);
    expect(m('nickname')).toBe(false);
  });

  it('ignores malformed custom patterns instead of throwing', () => {
    const m = buildKeyMatcher(rules({ bodyKeyPatterns: ['([', 'ssn'] }));
    expect(m('ssn')).toBe(true);
    expect(m('token')).toBe(true);
  });
});

describe('redactHeaders', () => {
  const headers: NetHeader[] = [
    { name: 'Authorization', value: 'Bearer abc' },
    { name: 'Cookie', value: 'sid=1' },
    { name: 'Content-Type', value: 'application/json' },
    { name: 'X-Custom', value: 'keep-me' },
  ];

  it('redacts blocklisted headers case-insensitively, preserves others', () => {
    const out = redactHeaders(headers, EMPTY_RULES);
    expect(out).toEqual([
      { name: 'Authorization', value: REDACTED },
      { name: 'Cookie', value: REDACTED },
      { name: 'Content-Type', value: 'application/json' },
      { name: 'X-Custom', value: 'keep-me' },
    ]);
  });

  it('redacts custom header names (case-insensitive)', () => {
    const out = redactHeaders(headers, rules({ headerNames: ['X-Custom'] }));
    expect(out.find((h) => h.name === 'X-Custom')?.value).toBe(REDACTED);
  });

  it('does not mutate the input array or objects', () => {
    const snapshot = structuredClone(headers);
    redactHeaders(headers, rules({ headerNames: ['x-custom'] }));
    expect(headers).toEqual(snapshot);
  });
});

describe('redactHeaders — addresses', () => {
  it('redacts private query values inside headers that carry an address', () => {
    const value = (name: string, input: string) => redactHeaders([{ name, value: input }], EMPTY_RULES)[0]!.value;
    expect(value('Referer', 'https://a.test/login?email=jane@x.com&q=1')).toBe(`https://a.test/login?email=${REDACTED}&q=1`);
    expect(value('location', '/cb?token=SECRET')).toBe(`/cb?token=${REDACTED}`);
    expect(value('Content-Location', '/cb#access_token=SECRET')).toBe(`/cb#access_token=${REDACTED}`);
    expect(value(':path', '/cb?token=SECRET&q=1')).toBe(`/cb?token=${REDACTED}&q=1`);
    expect(value('Refresh', '0; url=/cb?token=SECRET')).toBe(`0; url=/cb?token=${REDACTED}`);
    expect(value('X-Note', '/cb?token=visible')).toBe('/cb?token=visible');
  });

  it('still hides a whole address header the user blocked', () => {
    const out = redactHeaders([{ name: 'Referer', value: 'https://a.test/' }], rules({ headerNames: ['referer'] }));
    expect(out[0]!.value).toBe(REDACTED);
  });
});

describe('redactBody — JSON', () => {
  it('redacts top-level matching keys and re-stringifies pretty', () => {
    const input = JSON.stringify({ username: 'joe', password: 'hunter2' });
    const { text, redacted } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(redacted).toBe(true);
    const parsed = JSON.parse(text);
    expect(parsed).toEqual({ username: REDACTED, password: REDACTED });
    // pretty-printed with 2-space indent
    expect(text).toContain('\n  ');
  });

  it('recurses into nested objects and arrays', () => {
    const input = JSON.stringify({
      user: { name: 'joe', apiKey: 'k1' },
      items: [{ token: 't1' }, { token: 't2' }],
      list: [1, 2, 3],
    });
    const { text, redacted } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(redacted).toBe(true);
    expect(JSON.parse(text)).toEqual({
      user: { name: 'joe', apiKey: REDACTED },
      items: [{ token: REDACTED }, { token: REDACTED }],
      list: [1, 2, 3],
    });
  });

  it('redacts an entire array/subtree when the container key itself matches', () => {
    const input = JSON.stringify({ tokens: [{ token: 't1' }], name: 'joe' });
    const { text } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(JSON.parse(text)).toEqual({ tokens: REDACTED, name: 'joe' });
  });

  it('redacts an entire subtree when the key itself matches', () => {
    const input = JSON.stringify({ credentials: { user: 'a', pass: 'b' } });
    const { text } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(JSON.parse(text)).toEqual({ credentials: REDACTED });
  });

  it('applies custom body key patterns', () => {
    const input = JSON.stringify({ ssn: '111', name: 'joe' });
    const { text, redacted } = redactBody(
      input,
      'application/json',
      rules({ bodyKeyPatterns: ['ssn'] }),
    );
    expect(redacted).toBe(true);
    expect(JSON.parse(text)).toEqual({ ssn: REDACTED, name: 'joe' });
  });

  it('detects JSON without a mime type via shape sniffing', () => {
    const input = JSON.stringify({ token: 'abc' });
    const { text, redacted } = redactBody(input, undefined, EMPTY_RULES);
    expect(redacted).toBe(true);
    expect(JSON.parse(text)).toEqual({ token: REDACTED });
  });

  it('reports redacted=false and leaves text unchanged when nothing matches', () => {
    const input = JSON.stringify({ name: 'joe', count: 3 });
    const { text, redacted } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(redacted).toBe(false);
    expect(text).toBe(input);
  });

  it('returns malformed JSON unchanged without throwing', () => {
    const input = '{ this is not: valid json, password: ';
    expect(() => redactBody(input, 'application/json', EMPTY_RULES)).not.toThrow();
    const { text, redacted } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(redacted).toBe(false);
    expect(text).toBe(input);
  });

  it("redacts JSON behind a )]}' prefix and keeps the prefix", () => {
    const input = `)]}'\n{"token":"SECRET","ok":1}`;
    const { text, redacted } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(redacted).toBe(true);
    expect(text.startsWith(")]}'\n")).toBe(true);
    expect(text).not.toContain('SECRET');
    expect(JSON.parse(text.slice(5))).toEqual({ token: REDACTED, ok: 1 });
  });

  it('redacts newline-delimited JSON line by line', () => {
    const input = '{"token":"A1","i":1}\n{"i":2}\n{"password":"B2"}\n';
    const { text, redacted } = redactBody(input, 'application/x-ndjson', EMPTY_RULES);
    expect(redacted).toBe(true);
    expect(text).not.toMatch(/A1|B2/);
    expect(text.split('\n').filter(Boolean).map((l) => JSON.parse(l))).toEqual([
      { token: REDACTED, i: 1 },
      { i: 2 },
      { password: REDACTED },
    ]);
  });

  it('handles JSON arrays at the top level', () => {
    const input = JSON.stringify([{ secret: 's' }, { ok: 1 }]);
    const { text, redacted } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(redacted).toBe(true);
    expect(JSON.parse(text)).toEqual([{ secret: REDACTED }, { ok: 1 }]);
  });
});

describe('redactBody — sign-in names', () => {
  it('redacts email and identifier values in JSON bodies', () => {
    const input = JSON.stringify({ identifier: 'jjayet.tngl.sh', email: 'a@b.co', count: 2 });
    const { text } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(JSON.parse(text)).toEqual({ identifier: REDACTED, email: REDACTED, count: 2 });
  });
});

describe('redactBody — evidence next to personal values', () => {
  const run = (value: unknown) => JSON.parse(redactBody(JSON.stringify(value), 'application/json', EMPTY_RULES).text);

  it('keeps flags and structure but hides every personal string', () => {
    expect(run({
      voicemailEnabled: true, emailVerified: false, email: 'j@x.com', userEmail: 'j@x.com', useremail: 'j@x.com',
      emails: ['j@x.com'], email2: { value: 'j@x.com', primary: true, id: 7, none: null },
    })).toEqual({
      voicemailEnabled: true, emailVerified: false, email: REDACTED, userEmail: REDACTED, useremail: REDACTED,
      emails: [REDACTED], email2: { value: REDACTED, primary: true, id: REDACTED, none: null },
    });
  });

  it('hides addresses and names used as keys, without losing entries', () => {
    expect(run({ emails: { 'jane@x.com': { primary: true }, 'bob@email.com': false }, usernames: { janedoe: true } })).toEqual({
      emails: { [REDACTED]: { primary: true }, [`${REDACTED} 2`]: false }, usernames: { [REDACTED]: true },
    });
  });

  it('hides an address used as a key also when it contains a secret-sounding word', () => {
    expect(run({ emails: { 'secretary@x.com': 'x', 'author@x.com': { a: 1 } } })).toEqual({
      emails: { [REDACTED]: REDACTED, [`${REDACTED} 2`]: { a: REDACTED } },
    });
  });

  it.each([
    [{ usernameToId: { 'jane.doe': true } }, { usernameToId: { [REDACTED]: true } }],
    [{ username_map: { 'jane.doe': { id: 1 } } }, { username_map: { [REDACTED]: { id: REDACTED } } }],
    [{ usernames: { design: { 'jane.doe': true } } }, { usernames: { [REDACTED]: { [REDACTED]: true } } }],
    [{ usernames: { tokenking: true } }, { usernames: { [REDACTED]: true } }],
    [{ usernames: [{ 'jane.doe': 'admin' }] }, { usernames: [{ [REDACTED]: REDACTED }] }],
    [{ usernames: { design: [{ 'jane.doe': true }] } }, { usernames: { [REDACTED]: [{ [REDACTED]: true }] } }],
    [{ usernameToId: [{ 'jane.doe': 1 }] }, { usernameToId: [{ [REDACTED]: REDACTED }] }],
    [{ usernames: { active: { 'jane.doe': true }, data: { 'bob.r': true } } }, { usernames: { active: { [REDACTED]: true }, data: { [REDACTED]: true } } }],
    [{ usernameToId: { data: { 'jane.doe': 1 } } }, { usernameToId: { data: { [REDACTED]: REDACTED } } }],
    [{ emailRecipients: { 'Jane Doe <jane@x.com>': 'sent' } }, { emailRecipients: { [REDACTED]: REDACTED } }],
    [{ emailStatus: { 'jane@corp': 'sent' } }, { emailStatus: { [REDACTED]: REDACTED } }],
  ])('hides people used as keys in %j', (value, expected) => {
    expect(run(value)).toEqual(expected);
  });

  it('keeps the field names of each person in a map', () => {
    const fields = { role: 'x', isAdmin: true, permissions: { canEdit: false }, status: { suspended: true } };
    const kept = { ...fields, role: REDACTED };
    expect(run({ byEmail: { 'j@x.com': fields }, usersByUsername: { jane: fields }, emails: { 'j@x.com': fields } })).toEqual({
      byEmail: { [REDACTED]: kept }, usersByUsername: { [REDACTED]: kept }, emails: { [REDACTED]: kept },
    });
  });

  it('keeps the field names of a list of records', () => {
    expect(run({ emails: [{ email: 'j@x.com', role: 'x', primary: true }] })).toEqual({
      emails: [{ email: REDACTED, role: REDACTED, primary: true }],
    });
  });

  it('keeps the names of settings about email', () => {
    const settings = {
      email_notifications: { comments: true, mentions: false }, emailSettings: { marketing: false },
      notifications: { email: { comments: true } },
    };
    expect(run(settings)).toEqual(settings);
    expect(run({ byEmail: { jane: true }, notifications: { email: { 'jane@x.com': true } } })).toEqual({
      byEmail: { [REDACTED]: true }, notifications: { email: { [REDACTED]: true } },
    });
  });

  it.each(['invoiceMail', 'invoice_email', 'invoice-mail'])('hides the address under %s', (key) => {
    expect(run({ [key]: 'jane@x.com' })).toEqual({ [key]: REDACTED });
  });

  it('still hides everything under a secret key, also inside a personal one', () => {
    expect(run({ password: { a: true }, email: { token: { b: true } } })).toEqual({ password: REDACTED, email: { token: REDACTED } });
  });

  it('hides everything under a custom key', () => {
    const { text } = redactBody('{"emailFlag":{"on":true}}', 'application/json', rules({ bodyKeyPatterns: ['emailFlag'] }));
    expect(JSON.parse(text)).toEqual({ emailFlag: REDACTED });
  });

  it('does not treat voicemail as an email', () => {
    expect(run({ voicemail: 'on' })).toEqual({ voicemail: 'on' });
  });
});

describe('redactBody — multipart forms', () => {
  const part = (name: string, value: string, extra = '') => `--X1\r\nContent-Disposition: form-data; name="${name}"${extra}\r\n\r\n${value}\r\n`;
  const body = part('email', 'jane@x.com') + part('password', 'line1\r\nline2') + part('city', 'Pune') + '--X1--\r\n';
  const expected = part('email', REDACTED) + part('password', REDACTED) + part('city', 'Pune') + '--X1--\r\n';

  it('hides a multipart password even with spaces around the equals sign', () => {
    const form = '--X1\r\nContent-Disposition: form-data; name = "password"\r\n\r\ntest-secret\r\n--X1--\r\n';
    expect(redactBody(form, 'multipart/form-data; boundary=X1', EMPTY_RULES).text).not.toContain('test-secret');
  });

  it.each(['multipart/form-data; boundary=X1', 'multipart/form-data; boundary="X1"', 'multipart/form-data', undefined])(
    'hides private fields and keeps the rest readable (%s)',
    (mime) => {
      expect(redactBody(body, mime, EMPTY_RULES)).toEqual({ text: expected, redacted: true });
    },
  );

  it('leaves a form without private fields unchanged', () => {
    const plain = part('city', 'Pune') + '--X1--\r\n';
    expect(redactBody(plain, 'multipart/form-data; boundary=X1', EMPTY_RULES)).toEqual({ text: plain, redacted: false });
  });

  it('hides a private value in a form that was cut short', () => {
    const { text } = redactBody('--X1\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunt', 'multipart/form-data; boundary=X1', EMPTY_RULES);
    expect(text).not.toContain('hunt');
  });

  it('hides private values in a JSON field of the form', () => {
    const json = '{"variables":{"email":"jane@x.com","password":"hunter2","city":"Pune"}}';
    const { text, redacted } = redactBody(part('operations', json) + '--X1--\r\n', 'multipart/form-data; boundary=X1', EMPTY_RULES);
    expect(redacted).toBe(true);
    expect(text).not.toMatch(/jane@x.com|hunter2/);
    expect(text).toContain('Pune');
    expect(text.endsWith('\r\n--X1--\r\n')).toBe(true);
  });

  it('hides a form it cannot read', () => {
    expect(redactBody('password hunter2', 'multipart/form-data; boundary=X1', EMPTY_RULES)).toEqual({ text: REDACTED, redacted: true });
  });
});

describe('redactBody — event streams', () => {
  const MIME = 'text/event-stream;charset=utf-8';

  it('hides private values in the data of each event and keeps the rest', () => {
    const text = 'event: hello\nid: 7\ndata: {"token":"SECRET","n":1}\n\ndata: {"n":2}\n\ndata: [DONE]\n\n';
    const r = redactBody(text, MIME, EMPTY_RULES);
    expect(r.redacted).toBe(true);
    expect(r.text).toBe(
      `event: hello\nid: 7\ndata: {"token":"${REDACTED}","n":1}\n\ndata: {"n":2}\n\ndata: [DONE]\n\n`,
    );
  });

  it.each(['\n', '\r\n', '\r'])('reads data that goes over more than one line (%j)', (newline) => {
    const text = ['data:{"token":', 'data:"SECRET", "line":"a\u2028b"}', '', ''].join(newline);
    const r = redactBody(text, MIME, EMPTY_RULES);
    expect(r.redacted).toBe(true);
    expect(r.text).not.toContain('SECRET');
    expect(r.text).toContain('a\u2028b');
  });

  it('leaves a stream without private values unchanged', () => {
    const text = ': ping\n\ndata: {"delta":"Hello"}\n\n';
    expect(redactBody(text, MIME, EMPTY_RULES)).toEqual({ text, redacted: false });
  });
});

describe('redactBody — form-urlencoded', () => {
  it('redacts matching keys by mime type, preserving order and other params', () => {
    const input = 'username=joe&password=hunter2&remember=1';
    const { text, redacted } = redactBody(
      input,
      'application/x-www-form-urlencoded',
      EMPTY_RULES,
    );
    expect(redacted).toBe(true);
    expect(text).toBe(`username=${REDACTED}&password=${REDACTED}&remember=1`);
  });

  it('detects form bodies without a mime type via shape sniffing', () => {
    const input = 'access_token=abc&scope=read';
    const { text, redacted } = redactBody(input, undefined, EMPTY_RULES);
    expect(redacted).toBe(true);
    expect(text).toBe(`access_token=${REDACTED}&scope=read`);
  });

  it('matches keys after url-decoding', () => {
    const input = 'api%5Fkey=xyz&q=hi';
    const { text, redacted } = redactBody(
      input,
      'application/x-www-form-urlencoded',
      EMPTY_RULES,
    );
    expect(redacted).toBe(true);
    expect(text).toBe(`api%5Fkey=${REDACTED}&q=hi`);
  });

  it('leaves non-matching form bodies unchanged', () => {
    const input = 'name=joe&city=nyc';
    const { text, redacted } = redactBody(
      input,
      'application/x-www-form-urlencoded',
      EMPTY_RULES,
    );
    expect(redacted).toBe(false);
    expect(text).toBe(input);
  });
});

describe('redactBody — other', () => {
  it('returns plain text unchanged', () => {
    const input = 'just some plain text with a password in it';
    const { text, redacted } = redactBody(input, 'text/plain', EMPTY_RULES);
    expect(redacted).toBe(false);
    expect(text).toBe(input);
  });

  it('handles empty input', () => {
    const { text, redacted } = redactBody('', undefined, EMPTY_RULES);
    expect(redacted).toBe(false);
    expect(text).toBe('');
  });
});

describe('redactUrl', () => {
  it.each([
    ['/items?key=sample&page=2', `/items?key=${REDACTED}&page=2`],
    ['/items?KEY=a&kEy=b&%6Bey=c#key=d', `/items?KEY=${REDACTED}&kEy=${REDACTED}&%6Bey=${REDACTED}#key=${REDACTED}`],
    ['/go?next=%2Fitems%3Fkey%3Dsample', `/go?next=%2Fitems%3Fkey%3D${REDACTED}`],
  ])('masks URL parameters named key in %s', (url, expected) => {
    expect(redactUrl(url, EMPTY_RULES)).toBe(expected);
  });

  it('keeps unrelated query names and ordinary JSON keys readable', () => {
    const url = '/items?keyboard=us&monkey=capuchin&sortKey=price';
    expect(redactUrl(url, EMPTY_RULES)).toBe(url);
    const body = redactBody('{"key":"ArrowUp"}', 'application/json', EMPTY_RULES);
    expect(JSON.parse(body.text)).toEqual({ key: 'ArrowUp' });
  });

  it('redacts matching query-param values, keeps structure', () => {
    const out = redactUrl(
      'https://api.example.com/v1/data?token=abc123&page=2',
      EMPTY_RULES,
    );
    expect(out).toBe(
      `https://api.example.com/v1/data?token=${REDACTED}&page=2`,
    );
  });

  it('preserves the fragment', () => {
    const out = redactUrl('https://x.com/p?auth=z&q=1#section', EMPTY_RULES);
    expect(out).toBe(`https://x.com/p?auth=${REDACTED}&q=1#section`);
  });

  it.each([
    ['/cb#access_token=S&refresh_token=R&state=1', `/cb#access_token=${REDACTED}&refresh_token=${REDACTED}&state=1`],
    ['/#/login?email=jane@x.com', `/#/login?email=${REDACTED}`],
    ['/cb#access_token=S&redirect=/a?b=c', `/cb#access_token=${REDACTED}&redirect=/a?b=c`],
    ['/cb?token=A&q=1#id_token=B', `/cb?token=${REDACTED}&q=1#id_token=${REDACTED}`],
    ['/#/users/jane@x.com', `/#/users/${REDACTED}`],
    ['/#/users/jane%40x.com/edit?tab=1', `/#/users/${REDACTED}/edit?tab=1`],
  ])('redacts private values after the # in %s', (url, expected) => {
    expect(redactUrl(url, EMPTY_RULES)).toBe(expected);
  });

  it.each(['/p#section', '/#/items?page=2', '/p?q=1#', '/#'])('keeps the ordinary address %s', (url) => {
    expect(redactUrl(url, EMPTY_RULES)).toBe(url);
  });

  it('applies custom url param patterns', () => {
    const out = redactUrl(
      'https://x.com/p?tracking_id=xyz&q=1',
      rules({ urlParamPatterns: ['tracking_id'] }),
    );
    expect(out).toBe(`https://x.com/p?tracking_id=${REDACTED}&q=1`);
  });

  it('returns URLs without a query string unchanged', () => {
    const url = 'https://x.com/path/to/thing';
    expect(redactUrl(url, EMPTY_RULES)).toBe(url);
  });

  it('returns unchanged when no param matches', () => {
    const url = 'https://x.com/p?page=1&size=20';
    expect(redactUrl(url, EMPTY_RULES)).toBe(url);
  });

  it.each([
    ['email', '/signup/__data.json?email=late%40example.com&x-sveltekit-invalidated=10', `/signup/__data.json?email=${REDACTED}&x-sveltekit-invalidated=10`],
    ['sign-in identifier', '/xrpc/resolve?identifier=jjayet.tngl.sh', `/xrpc/resolve?identifier=${REDACTED}`],
    ['username', '/u?user_name=joe&page=2', `/u?user_name=${REDACTED}&page=2`],
    ['OAuth login hint', '/authorize?login_hint=joe&scope=x', `/authorize?login_hint=${REDACTED}&scope=x`],
    ['email under any name', '/track?to=ada%40example.com&q=1', `/track?to=${REDACTED}&q=1`],
    ['raw email under any name', '/track?u=ada@example.com', `/track?u=${REDACTED}`],
  ])('redacts a %s in the query', (_name, url, expected) => {
    expect(redactUrl(url, EMPTY_RULES)).toBe(expected);
  });

  it('keeps ordinary search and paging parameters', () => {
    const url = '/search?q=checkout+bug&page=2&sort=new';
    expect(redactUrl(url, EMPTY_RULES)).toBe(url);
  });

  it('works on relative URLs', () => {
    const out = redactUrl('/search?session=deadbeef&q=hi', EMPTY_RULES);
    expect(out).toBe(`/search?session=${REDACTED}&q=hi`);
  });

  it('matches param names after url-decoding', () => {
    const out = redactUrl('https://x.com/p?api%5Fkey=v&z=1', EMPTY_RULES);
    expect(out).toBe(`https://x.com/p?api%5Fkey=${REDACTED}&z=1`);
  });
});

/** What a private value is replaced by, everywhere in this text. */
const hide = (text: string, ...secrets: string[]) => secrets.reduce((out, secret) => out.replaceAll(secret, REDACTED), text);

describe('redactBody — short and foreign names of private values', () => {
  it.each([
    ['log=jane&pwd=hunter2&wp-submit=Log+In', 'jane', 'hunter2'],
    ['name=jane&pass=hunter2&op=Log+in', 'jane', 'hunter2'],
    ['user=jane&pw=hunter2&remember=1', 'jane', 'hunter2'],
    ['pass1=hunter2&pass2=hunter2&city=Pune', 'hunter2'],
    ['card_number=4111111111111111&exp_month=12&security_code=737', '4111111111111111', '737'],
    ['card[number]=4111111111111111&card[cvc]=737&amount=20', '4111111111111111', '737'],
    ['cards[0][number]=1234&cc-pan=5678&cards[0][title]=Todo', '1234', '5678'],
    ['pin=4711&page=2', '4711'],
    ['q=jane%40x.com&page=2', 'jane%40x.com'],
    ['_csrf=a1b2&city=Pune', 'a1b2'],
    ['usuario=jane&senha=hunter2&lang=pt', 'hunter2'],
  ])('hides them in the form %s', (form, ...secrets) => {
    const { text, redacted } = redactBody(form, 'application/x-www-form-urlencoded', EMPTY_RULES);
    expect(text).toBe(hide(form, ...secrets));
    expect(redacted).toBe(true);
  });

  const run = (value: unknown) => JSON.parse(redactBody(JSON.stringify(value), 'application/json', EMPTY_RULES).text);

  it('hides them in JSON', () => {
    for (const value of [
      { login: 'x', pwd: 'x', otp: 'x' }, { cardNumber: 'x', cvc: 'x' }, { iban: 'x', accountNumber: 'x', ssn: 'x', routing_number: 1 },
      { user_pass: 'x', 'verification-code': 'x', totpCode: 1, backupCodes: ['x', 'y'] }, { phoneNumber: 'x', mail: 'x' }, { jwt: 'x', _csrf: 'x' },
    ]) {
      const hidden = Object.fromEntries(Object.entries(value).map(([key, v]) => [key, Array.isArray(v) ? v.map(() => REDACTED) : REDACTED]));
      expect(run(value)).toEqual(hidden);
    }
    expect(run({ card: { number: 'x', cvc: 1, brand: 'visa', exp_month: 12 } })).toEqual({ card: { number: REDACTED, cvc: REDACTED, brand: 'visa', exp_month: 12 } });
  });

  it('hides addresses and card numbers whatever they are called', () => {
    expect(run({ to: 'jane@x.com', list: ['bob@x.com', 'Bob'], n: '4111 1111 1111 1111', id: 5555555555554444 })).toEqual({
      to: REDACTED, list: [REDACTED, 'Bob'], n: REDACTED, id: REDACTED,
    });
  });

  it('hides the value of a field that is named beside it', () => {
    expect(run([{ name: 'password', value: 'hunter2' }, { name: 'city', value: 'Pune' }, { field: 'user[pwd]', value: 5 }])).toEqual([
      { name: 'password', value: REDACTED }, { name: 'city', value: 'Pune' }, { field: 'user[pwd]', value: REDACTED },
    ]);
  });

  it.each([
    { code: 'ERR_CARD', pinned: 3, spinner: 'on', passRate: 98, passed: 12, compass: 'N', pinPosition: 4 },
    { businessName: 'ACME', className: 'btn', keyword: 'shoes', key: 'ISSUE-1', handle: 'red-shirt', account: 'main' },
    { cards: [{ title: 'To do' }], card: { title: 'To do' }, pin: { title: 'A cake' }, login: { title: 'Sign in' }, mail: { subject: 'Hi' } },
    { id: 1234567890123456, at: 1766460000000000, snowflake: '1234567890123456789', version: '4.17.21' },
    { userId: 42, customer_id: 'c_1', name: 'joe', lastLogin: '2026-01-01' },
  ])('keeps the ordinary values of %j', (value) => {
    expect(run(value)).toEqual(value);
  });
});

describe('redactBody — what is said about a private value', () => {
  const run = (value: unknown) => JSON.parse(redactBody(JSON.stringify(value), 'application/json', EMPTY_RULES).text);

  it('keeps flags, counts, kinds and authors', () => {
    const value = {
      posts: [{ id: 1, author: { name: 'Joe' }, authors: ['Joe'], coauthor: 'Ann', authority: 'high' }],
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 0 } }, max_tokens: 100, tokens: 9, sessions: 3,
      isAuthenticated: false, sessionExpired: true, token: null, passwordSet: true,
      token_type: 'bearer', authError: 'invalid_grant', expires_in: 3600, token_expires_in: 3600, sessionTimeout: 30, emailStatus: 'bounced',
    };
    expect(run(value)).toEqual(value);
  });

  it('still hides what could be the value itself', () => {
    expect(run({ tokens: { access: 'a', refresh: 'b' }, token: 123456, tokenCount: 3, tokens2: ['a'], authorization: 'x', authorized_key: 'x' })).toEqual({
      tokens: REDACTED, token: REDACTED, tokenCount: 3, tokens2: REDACTED, authorization: REDACTED, authorized_key: REDACTED,
    });
  });

  it('keeps a list of sessions without their ids', () => {
    expect(run({ total: 2, sessions: [{ id: 'abc', title: 'Keynote', token: 't' }, { id: 7, title: 'Panel' }] })).toEqual({
      total: 2, sessions: [{ id: REDACTED, title: 'Keynote', token: REDACTED }, { id: 7, title: 'Panel' }],
    });
    expect(run({ session: { id: 'abc', user: 'x' }, sessions: ['abc'], sessions2: { abc: {} } })).toEqual({ session: REDACTED, sessions: REDACTED, sessions2: REDACTED });
  });

  it('keeps what a server says is wrong with a private field', () => {
    const value = {
      message: 'Invalid data', errors: { password: ['is too short (minimum is 8 characters)'], email: ['is invalid', 'taken'], token: 'ERR_EXPIRED' },
      fieldErrors: { username: [{ code: 'taken', message: 'has already been taken' }] }, passwordError: 'Too short',
    };
    expect(run(value)).toEqual(value);
  });

  it('hides the value that is repeated in such a message', () => {
    expect(run({ errors: { email: ['jane@x.com is taken'], token: 'abc123', password: { message: 'too short', value: 'hunter' } } })).toEqual({
      errors: { email: [`${REDACTED} is taken`], token: REDACTED, password: { message: 'too short', value: REDACTED } },
    });
    expect(run({ errors: [{ msg: 'Invalid value', path: 'password', value: 'hunter2' }] })).toEqual({
      errors: [{ msg: 'Invalid value', path: 'password', value: REDACTED }],
    });
  });
});

describe('redactBody — private values inside other text', () => {
  const body = (text: string, mime?: string) => redactBody(text, mime, EMPTY_RULES).text.replace(/\s+/g, '');

  it.each([
    ['Socket.IO sign-in', '40{"token":"abc123"}', 'abc123'],
    ['Socket.IO event', '42/admin,["login",{"email":"jane@x.com","password":"hunter2"}]', 'jane@x.com', 'hunter2'],
    ['SockJS', 'a["{\\"token\\":\\"abc123\\"}"]', 'abc123'],
    ['Phoenix', '["4","7","lv:phx-F1","event",{"type":"form","value":"user%5Bemail%5D=jane%40x.com&user%5Bpassword%5D=hunter2&city=Pune"}]', 'jane%40x.com', 'hunter2'],
    ['ActionCable', '{"command":"message","data":"{\\"email\\":\\"jane@x.com\\",\\"password\\":\\"hunter2\\",\\"city\\":\\"Pune\\"}"}', 'jane@x.com', 'hunter2'],
    ['SignalR', '{"type":1,"arguments":[{"password":"hunter2"}]}\u001e{"type":6}\u001e', 'hunter2'],
    ['STOMP', 'CONNECT\npasscode:hunter2\nheart-beat:0,0\n\n\u0000', 'hunter2'],
    ['an event stream', 'event: user\ndata: {"token":"abc123","city":"Pune"}\n\ndata: {"n":1}\n\n', 'abc123'],
    ['JSONP', 'done({"token":"abc123","n":1});', 'abc123'],
    ['XML', '<Login a="1"><Email>jane@x.com</Email><ns:Password Type="x"><![CDATA[hunter2]]></ns:Password><City>Pune</City></Login>', 'jane@x.com', '<![CDATA[hunter2]]>'],
    ['XML attributes', '<user email="jane@x.com" city="Pune"/>', 'jane@x.com'],
    ['GraphQL', 'mutation { login(email: "jane@x.com", password: "hunter2", pin: 4711) { id } }', 'jane@x.com', 'hunter2', '4711'],
    ['JSON that was cut off', '{"user":{"password":"hun\\"ter2","city":"Pune","token":"abc', 'hun\\"ter2', 'abc'],
    ['a page with data in it', '<script>window.user = {"accessToken":"abc123","name":"Joe"}; x = { password: \'hunter2\' }</script>', 'abc123', 'hunter2'],
    ['a page with JSON in a string', '<script>go("{\\"token\\":\\"abc123\\",\\"n\\":1}")</script>', 'abc123'],
    ['a page with JSON in lines in a string', 'go("{\\n\\"token\\":\\"abc123\\",\\n\\"n\\":1}")', 'abc123'],
    ['a filled form', '<input type="hidden" name="csrf_token" value="abc123"><meta content="a9" name="csrf-token"><input name=city value="Pune">', 'abc123', 'a9'],
    ['a link', '<a href="/reset?token=abc123&amp;step=2">Go</a>', 'abc123'],
    ['a web token', 'got eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl back', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl'],
  ])('hides them in %s', (_name, text, ...secrets) => {
    expect(body(text)).toBe(hide(text, ...secrets).replace(/\s+/g, ''));
  });

  it('hides private parameters of addresses in JSON', () => {
    expect(JSON.parse(body('{"next":"https://a.test/reset?token=abc123&step=2","path":"/in?email=jane@x.com#a","img":"/a.png?w=2"}'))).toEqual({
      next: `https://a.test/reset?token=${REDACTED}&step=2`, path: `/in?email=${REDACTED}#a`, img: '/a.png?w=2',
    });
  });

  it.each([
    'Password must be at least 8 characters. Token: expired. Session: closed',
    'Sign in: ok\nToken: expired\nAuth: failed',
    '<label for="password">Password</label><input name="password" type="password" placeholder="Password">',
    '.password:hover{color:red}\n.token{width:20px}',
    'if (session === undefined) token = next; const key = items.length;',
    '42["ping",{"at":1}]',
  ])('keeps %j', (text) => {
    expect(redactBody(text, undefined, EMPTY_RULES)).toEqual({ text, redacted: false });
  });

  it('reads large and odd texts quickly', () => {
    const started = performance.now();
    for (const text of [
      'a{color:red}\nvar a = {"b":1}; b = "c"; '.repeat(40_000), `"password":"${'\\'.repeat(200_000)}`, `x ${'\\'.repeat(200_000)}`,
      '<input '.repeat(30_000), `x=${'a'.repeat(200_000)}`, 'token = '.repeat(30_000), `{"errors":{"email":"x ${'a'.repeat(200_000)}"}}`,
    ]) redactBody(text, 'text/html', EMPTY_RULES);
    redactUrl(`https://a.test/${'a'.repeat(200_000)}?x=${'b%40'.repeat(50_000)}`, EMPTY_RULES);
    // Under a second, or many minutes when an expression goes wrong.
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 60_000);

  it('leaves the lines of a program alone', () => {
    const text = 'sessionToken = readToken(1);\nauthState = left[i]';
    expect(redactBody(text, 'text/javascript', EMPTY_RULES)).toEqual({ text, redacted: false });
  });

  it('follows the rules somebody added, also there', () => {
    const { text } = redactBody('data: {"badge":"b7"}\n<badge>b8</badge> badge="b9"', undefined, rules({ bodyKeyPatterns: ['badge'] }));
    expect(text).not.toMatch(/b[789]/);
  });
});

describe('redactHeaders — secrets under other names', () => {
  const value = (name: string, input = 'abc123') => redactHeaders([{ name, value: input }], EMPTY_RULES)[0]!.value;

  it.each(['X-CSRF-Token', 'X-Access-Token', 'apikey', 'X-Session-Id', 'X-Shopify-Access-Token', 'X-Amz-Security-Token', 'X-User-Email', 'X-GitHub-OTP'])('hides %s', (name) => {
    expect(value(name)).toBe(REDACTED);
  });

  it.each([
    ['access-control-allow-headers', 'authorization, x-csrf-token'], [':authority', 'app.test'], ['x-oauth-scopes', 'repo'],
    ['x-ratelimit-remaining-tokens', '99'], ['content-type', 'text/html'], ['x-request-id', 'abc123'],
  ])('keeps %s', (name, input) => {
    expect(value(name, input)).toBe(input);
  });

  it.each(['HX-Current-URL', 'Next-Url', 'X-Original-Uri', 'HX-Redirect'])('hides private parameters in %s', (name) => {
    expect(value(name, '/a?token=abc123&page=2')).toBe(`/a?token=${REDACTED}&page=2`);
  });

  it('hides them in every address of a Link header', () => {
    const link = '<https://a.test/x?page=2&token=abc123>; rel="next", <https://a.test/x?token=abc123&page=9>; rel="last"';
    expect(value('link', link)).toBe(hide(link, 'abc123'));
  });
});

describe('redactUrl — addresses in addresses', () => {
  it.each([
    ['/login?next=%2Finvite%3Femail%3Djane%40x.com%26token%3Dabc123%26step%3D2', 'jane%40x.com', 'abc123'],
    ['https://stats.test/c?dl=https%3A%2F%2Fa.test%2Fr%3Ftoken%3Dabc123&v=1', 'abc123'],
    ['https://a.test/login?user=jane&pass=hunter2&page=1', 'jane', 'hunter2'],
    ['/check?otp=123456&page=1', '123456'],
    ['https://jane:hunter2@a.test/x', 'jane:hunter2'],
    ['https://a.test/u/jane@x.com/settings', 'jane@x.com'],
    ['https://a.test/u/jane%40x.com?tab=1', 'jane%40x.com'],
    ['mailto:jane@x.com', 'jane@x.com'],
    ['/graphql?variables=%7B%22email%22%3A%22jane%40x.com%22%2C%22n%22%3A1%7D', 'jane%40x.com'],
    ['/page;jsessionid=1A2B3C?x=1', '1A2B3C'],
    ['/subscribe?jane@x.com', 'jane@x.com'],
    ['/cb?code=SplxlOBeZQQYbYS6WxSbIA&state=xyz', 'SplxlOBeZQQYbYS6WxSbIA'],
    ['https://files.test/a.pdf?X-Amz-Date=1&X-Amz-Signature=abc123', 'abc123'],
    ['/v/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl/x', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl'],
  ])('hides them in %s', (url, ...secrets) => {
    expect(redactUrl(url, EMPTY_RULES).replaceAll(encodeURIComponent(REDACTED), REDACTED)).toBe(hide(url, ...secrets));
  });

  it.each([
    '/go?next=%2Fcart%3Fstep%3D2&code=ERR_CARD', 'https://cdn.test/npm/react@18.2.0/index.js', '/logo@2x.png', '/lodash@4.17.21.tgz', '/@jane/post',
    '/list?author=joe&max_tokens=100&user=me', 'https://a.test/x?filter=%7B%22page%22%3A1%7D', 'data:,',
  ])('keeps %s', (url) => {
    expect(redactUrl(url, EMPTY_RULES)).toBe(url);
  });

  // It is no address but the thing itself, such as the picture of a passport before it is sent.
  it.each([
    ['data:image/jpeg;base64,/9j/4AAQSkZJRg==', `data:image/jpeg;base64,${REDACTED}`],
    ['DATA:text/html;charset=utf-8,<h1>Jane</h1>#top?a=b', `data:text/html,${REDACTED}`],
    ['data:application/pdf;name=jane-doe.pdf;base64,JVBERi0=', `data:application/pdf;base64,${REDACTED}`],
    ['data:,Jane', `data:,${REDACTED}`],
    ['data:Jane', `data:${REDACTED}`],
  ])('tells of %s only what kind of thing it is', (url, kind) => {
    expect(redactUrl(url, EMPTY_RULES)).toBe(kind);
    expect(redactUrl(kind, EMPTY_RULES)).toBe(kind);
  });

  it('reads a result again without a change', () => {
    const once = redactUrl('/login?next=%2Fi%3Ftoken%3Dabc&token=x', EMPTY_RULES);
    expect(redactUrl(once, EMPTY_RULES)).toBe(once);
  });
});

describe('redactText', () => {
  it('hides private values in a message', () => {
    expect(redactText('signed in {"email":"jane@x.com","n":1} at https://a.test/x?token=abc', EMPTY_RULES)).toBe(
      `signed in {"email":"${REDACTED}","n":1} at https://a.test/x?token=${REDACTED}`,
    );
    expect(redactText('{"token":"abc","n":[1]}', EMPTY_RULES)).toBe(`{"token":"${REDACTED}","n":[1]}`);
    expect(redactText('TypeError: password is undefined', EMPTY_RULES)).toBe('TypeError: password is undefined');
  });
});
