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
  redactSecretsInText,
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

  it('redacts URL passwords containing apostrophes without consuming quotes', () => {
    expect(
      redactUrlsInText("fetch('https://user:pa'ss@example.test/file?token=secret')", EMPTY_RULES),
    ).toBe(`fetch('https://user:${REDACTED}@example.test/file?token=${REDACTED}')`);
    expect(
      redactUrlsInText("failed at //user:pa'ss@example.test/file", EMPTY_RULES),
    ).toBe(`failed at //user:${REDACTED}@example.test/file`);
  });

  it('does not join adjacent quoted values into a URL userinfo', () => {
    const input = "connect('https://example.test:8443','ops@example.test')";
    expect(redactUrlsInText(input, EMPTY_RULES)).toBe(input);
  });

  it('redacts cloud signing parameters and URL passwords in diagnostic text', () => {
    const input = [
      'Request failed at https://acct.blob.core.windows.net/c/file.pdf' +
        '?sv=2022-11-02&sig=FAKE_SAS_SIGNATURE',
      'GET //admin:FAKE_PASSWORD@internal.example.com/report?key=AIzaFAKE failed',
    ].join('\n');
    expect(redactUrlsInText(input, EMPTY_RULES)).toBe([
      'Request failed at https://acct.blob.core.windows.net/c/file.pdf' +
        `?sv=2022-11-02&sig=${REDACTED}`,
      `GET //admin:${REDACTED}@internal.example.com/report?key=${REDACTED} failed`,
    ].join('\n'));
  });
});

describe('redactSecretsInText', () => {
  const JWT_SAMPLE =
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';

  it('redacts Bearer and Basic credentials, keeping the scheme', () => {
    expect(
      redactSecretsInText('Authorization: Bearer abcdef0123456789abcdef', EMPTY_RULES),
    ).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(
      redactSecretsInText('sent Bearer abcdef0123456789abcdef to /api', EMPTY_RULES),
    ).toBe(`sent Bearer ${REDACTED} to /api`);
    expect(
      redactSecretsInText('header Basic dXNlcjpwYXNzd29yZDEyMw==', EMPTY_RULES),
    ).toBe(`header Basic ${REDACTED}`);
  });

  it('redacts JSON Web Tokens anywhere in the text', () => {
    expect(
      redactSecretsInText(`session restored from ${JWT_SAMPLE} ok`, EMPTY_RULES),
    ).toBe(`session restored from ${REDACTED} ok`);
  });

  it('redacts values under secret-looking keys in key=value and key: value text', () => {
    expect(
      redactSecretsInText('login failed: password=hunter2 user=ali', EMPTY_RULES),
    ).toBe(`login failed: password=${REDACTED} user=ali`);
    expect(redactSecretsInText('api_key: sk_live_123, region: eu', EMPTY_RULES)).toBe(
      `api_key: ${REDACTED}, region: eu`,
    );
    expect(
      redactSecretsInText(`config {apiKey: 'sk_live_123', debug: true}`, EMPTY_RULES),
    ).toBe(`config {apiKey: '${REDACTED}', debug: true}`);
  });

  it('redacts a logged JSON string structurally, including nested secrets', () => {
    const input = JSON.stringify({
      user: 'ali',
      accessToken: 'sk_live_123',
      session: { id: 'abc' },
    });
    expect(JSON.parse(redactSecretsInText(input, EMPTY_RULES))).toEqual({
      user: 'ali',
      accessToken: REDACTED,
      session: REDACTED,
    });
  });

  it('redacts quoted keys inside text that is not whole JSON', () => {
    expect(
      redactSecretsInText('response {"user":"ali","token":"t-123"} (200)', EMPTY_RULES),
    ).toBe(`response {"user":"ali","token":"${REDACTED}"} (200)`);
  });

  it('honors custom body key patterns', () => {
    expect(
      redactSecretsInText(
        'ticket=T-99 order=42',
        rules({ bodyKeyPatterns: ['^ticket$'] }),
      ),
    ).toBe(`ticket=${REDACTED} order=42`);
  });

  it('redacts private keys and whole-name OTP values in text', () => {
    expect(
      redactSecretsInText(
        'loaded private_key=SECRET_KEY and otp=123456 for user',
        EMPTY_RULES,
      ),
    ).toBe(`loaded private_key=${REDACTED} and otp=${REDACTED} for user`);
    expect(redactSecretsInText('otp_attempts=3 keyword=visible', EMPTY_RULES)).toBe(
      'otp_attempts=3 keyword=visible',
    );
  });

  it('redacts full unquoted PEM blocks in text', () => {
    const pem = [
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAoIBAQC7',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    expect(
      redactSecretsInText(`loaded private_key=${pem} for user`, EMPTY_RULES),
    ).toBe(`loaded private_key=${REDACTED} for user`);
    expect(redactSecretsInText(`error: ${pem}`, EMPTY_RULES)).toBe(
      `error: ${REDACTED}`,
    );
  });

  it('redacts OTP and colon-bearing values after other key/value text', () => {
    expect(redactSecretsInText('Login failed: otp: 123456', EMPTY_RULES)).toBe(
      `Login failed: otp: ${REDACTED}`,
    );
    expect(
      redactSecretsInText('password: hunter2:foo user=ali', EMPTY_RULES),
    ).toBe(`password: ${REDACTED} user=ali`);
    expect(
      redactSecretsInText('Authentication: password= demo123', EMPTY_RULES),
    ).toBe(`Authentication: password= ${REDACTED}`);
    expect(
      redactSecretsInText('Authentication: password=demo123', EMPTY_RULES),
    ).toBe(`Authentication: password=${REDACTED}`);
  });

  it('leaves ordinary diagnostics readable', () => {
    for (const input of [
      'token expired, please sign in again',
      'Missing Bearer token',
      'Basic setup complete',
      'password reset email sent',
      'token: null',
      'Uncaught TypeError: x is undefined',
      '    at login (https://app.test/auth.js:12:5)',
      'GET https://app.test/session/list 500',
    ]) {
      expect(redactSecretsInText(input, EMPTY_RULES)).toBe(input);
    }
  });

  it('is idempotent on already redacted text', () => {
    const once = redactSecretsInText(
      'password=hunter2 Bearer abcdef0123456789abcdef',
      EMPTY_RULES,
    );
    expect(redactSecretsInText(once, EMPTY_RULES)).toBe(once);
  });
});

describe('buildKeyMatcher', () => {
  it('matches defaults', () => {
    const m = buildKeyMatcher(EMPTY_RULES);
    expect(m('authToken')).toBe(true);
    expect(m('nickname')).toBe(false);
  });

  it('matches private keys and whole-name OTP keys, not ordinary words', () => {
    const m = buildKeyMatcher(EMPTY_RULES);
    for (const k of ['private_key', 'privateKey', 'private-key', 'otp', 'OTP']) {
      expect(m(k)).toBe(true);
    }
    for (const k of ['keyword', 'monkey', 'sigma', 'otp_attempts', 'otpCode']) {
      expect(m(k)).toBe(false);
    }
  });

  it('honors custom body key patterns (case-insensitive)', () => {
    const m = buildKeyMatcher(rules({ bodyKeyPatterns: ['ssn', 'pin'] }));
    expect(m('SSN')).toBe(true);
    expect(m('user_pin')).toBe(true);
    expect(m('email')).toBe(false);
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

describe('redactBody — JSON', () => {
  it('redacts top-level matching keys and re-stringifies pretty', () => {
    const input = JSON.stringify({ username: 'joe', password: 'hunter2' });
    const { text, redacted } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(redacted).toBe(true);
    const parsed = JSON.parse(text);
    expect(parsed).toEqual({ username: 'joe', password: REDACTED });
    // pretty-printed with 2-space indent
    expect(text).toContain('\n  ');
  });

  it('preserves __proto__ properties while recursively redacting JSON', () => {
    const input =
      '{"__proto__":{"token":"nested-token","nested":{"password":"nested-password"}},"safe":"kept"}';
    const { text, redacted } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(redacted).toBe(true);

    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(true);
    expect(parsed['__proto__']).toEqual({
      token: REDACTED,
      nested: { password: REDACTED },
    });
    expect(parsed['safe']).toBe('kept');
  });

  it('preserves nested __proto__ properties inside arrays', () => {
    const input =
      '{"items":[null,{"__proto__":{"token":"abc","nested":{"password":"xyz","id":7}}},false]}';
    const { text, redacted } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(redacted).toBe(true);

    const parsed = JSON.parse(text);
    expect(Object.prototype.hasOwnProperty.call(parsed.items[1], '__proto__')).toBe(true);
    expect(parsed).toEqual({
      items: [
        null,
        { ['__proto__']: { token: REDACTED, nested: { password: REDACTED, id: 7 } } },
        false,
      ],
    });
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

  it('redacts private keys and whole-name OTP fields in JSON', () => {
    const input = JSON.stringify({
      private_key: '-----BEGIN PRIVATE KEY-----',
      privateKey: 'pk-2',
      otp: '123456',
      key: 'PROJ-123',
      otp_attempts: 3,
      keyword: 'visible',
    });
    const { text, redacted } = redactBody(input, 'application/json', EMPTY_RULES);
    expect(redacted).toBe(true);
    expect(JSON.parse(text)).toEqual({
      private_key: REDACTED,
      privateKey: REDACTED,
      otp: REDACTED,
      key: 'PROJ-123',
      otp_attempts: 3,
      keyword: 'visible',
    });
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

describe('redactBody — form-urlencoded', () => {
  it('redacts matching keys by mime type, preserving order and other params', () => {
    const input = 'username=joe&password=hunter2&remember=1';
    const { text, redacted } = redactBody(
      input,
      'application/x-www-form-urlencoded',
      EMPTY_RULES,
    );
    expect(redacted).toBe(true);
    expect(text).toBe(`username=joe&password=${REDACTED}&remember=1`);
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

  it('redacts private keys and whole-name OTP fields in form bodies', () => {
    const input = 'name=joe&private_key=pk-secret&otp=123456&otp_attempts=3';
    const { text, redacted } = redactBody(
      input,
      'application/x-www-form-urlencoded',
      EMPTY_RULES,
    );
    expect(redacted).toBe(true);
    expect(text).toBe(
      `name=joe&private_key=${REDACTED}&otp=${REDACTED}&otp_attempts=3`,
    );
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

  it('works on relative URLs', () => {
    const out = redactUrl('/search?session=deadbeef&q=hi', EMPTY_RULES);
    expect(out).toBe(`/search?session=${REDACTED}&q=hi`);
  });

  it('matches param names after url-decoding', () => {
    const out = redactUrl('https://x.com/p?api%5Fkey=v&z=1', EMPTY_RULES);
    expect(out).toBe(`https://x.com/p?api%5Fkey=${REDACTED}&z=1`);
  });

  it('redacts cloud signed-link signatures and API keys by whole param name', () => {
    const azure =
      'https://acct.blob.core.windows.net/c/file.pdf' +
      '?sv=2022-11-02&sp=rw&sig=FAKE_SAS_SIGNATURE';
    expect(redactUrl(azure, EMPTY_RULES)).toBe(
      'https://acct.blob.core.windows.net/c/file.pdf' +
        `?sv=2022-11-02&sp=rw&sig=${REDACTED}`,
    );

    const cloudFront =
      'https://d.test/file?Expires=1&Signature=FAKE_SIGNATURE&Key-Pair-Id=K123';
    expect(redactUrl(cloudFront, EMPTY_RULES)).toBe(
      `https://d.test/file?Expires=1&Signature=${REDACTED}&Key-Pair-Id=K123`,
    );

    const google = 'https://googleapis.com/v1/items?key=AIzaFAKE&alt=json';
    expect(redactUrl(google, EMPTY_RULES)).toBe(
      `https://googleapis.com/v1/items?key=${REDACTED}&alt=json`,
    );

    const v4 =
      'https://bucket.test/object' +
      '?X-Amz-Signature=FAKE_AWS&X-Goog-Signature=FAKE_GCP&X-Amz-Expires=60';
    expect(redactUrl(v4, EMPTY_RULES)).toBe(
      'https://bucket.test/object' +
        `?X-Amz-Signature=${REDACTED}&X-Goog-Signature=${REDACTED}` +
        '&X-Amz-Expires=60',
    );
  });

  it('does not mask ordinary parameter names that only look like signing names', () => {
    const url = 'https://x.com/p?keyword=1&monkey=2&sigma=3&hotkey=4&Key-Pair-Id=K123';
    expect(redactUrl(url, EMPTY_RULES)).toBe(url);
  });

  it('redacts the password in URL userinfo and keeps the username', () => {
    expect(redactUrl('https://admin:hunter2@internal.example.com/', EMPTY_RULES)).toBe(
      `https://admin:${REDACTED}@internal.example.com/`,
    );
    expect(
      redactUrl(
        'https://admin:hunter2@internal.example.com/path?token=abc#frag',
        EMPTY_RULES,
      ),
    ).toBe(
      `https://admin:${REDACTED}@internal.example.com/path?token=${REDACTED}#frag`,
    );
    expect(redactUrl('//admin:hunter2@internal.example.com/file', EMPTY_RULES)).toBe(
      `//admin:${REDACTED}@internal.example.com/file`,
    );
    expect(redactUrl('https://admin@internal.example.com/', EMPTY_RULES)).toBe(
      'https://admin@internal.example.com/',
    );
  });

  it('is idempotent for URL userinfo passwords and redacted links', () => {
    const once = redactUrl(
      'https://admin:hunter2@x.com/p?sig=secret&key=secret',
      EMPTY_RULES,
    );
    expect(redactUrl(once, EMPTY_RULES)).toBe(once);
  });
});
