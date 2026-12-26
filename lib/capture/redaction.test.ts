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

describe('redactHeaders URL values', () => {
  const h = (value: string): NetHeader[] => [{ name: 'x-release', value }];

  it('redacts a sensitive query parameter in an absolute URL', () => {
    expect(redactHeaders(h('https://ci.test/b?token=SECRET&v=1'), EMPTY_RULES)).toEqual(
      h(`https://ci.test/b?token=${REDACTED}&v=1`),
    );
  });

  it('applies custom urlParamPatterns to header values', () => {
    const out = redactHeaders(h('https://ci.test/b?build=77'), rules({ urlParamPatterns: ['^build$'] }));
    expect(out).toEqual(h(`https://ci.test/b?build=${REDACTED}`));
  });

  it('leaves plain values and harmless URLs unchanged', () => {
    expect(redactHeaders(h('3f9c2ab'), EMPTY_RULES)).toEqual(h('3f9c2ab'));
    expect(redactHeaders(h('https://ci.test/b?v=1'), EMPTY_RULES)).toEqual(h('https://ci.test/b?v=1'));
  });

  it('does not mutate the input', () => {
    const input = h('https://ci.test/b?token=SECRET');
    redactHeaders(input, EMPTY_RULES);
    expect(input).toEqual(h('https://ci.test/b?token=SECRET'));
  });

  const named = (name: string, value: string): NetHeader[] => [{ name, value }];

  it.each([
    ['Location', '/cb?token=SECRET&v=1', `/cb?token=${REDACTED}&v=1`],
    ['Location', 'cb?token=SECRET', `cb?token=${REDACTED}`],
    ['LOCATION', 'https://ci.test/cb?token=SECRET', `https://ci.test/cb?token=${REDACTED}`],
    ['Content-Location', 'cb?token=SECRET', `cb?token=${REDACTED}`],
    [':path', '/api?session=SECRET&page=2', `/api?session=${REDACTED}&page=2`],
    ['x-release', '//ci.test/b?token=SECRET', `//ci.test/b?token=${REDACTED}`],
    ['x-release', './b?token=SECRET', `./b?token=${REDACTED}`],
    ['x-release', '../b?token=SECRET', `../b?token=${REDACTED}`],
    ['x-release', '?token=SECRET', `?token=${REDACTED}`],
  ])('redacts the URL in %s: %s', (name, value, expected) => {
    expect(redactHeaders(named(name, value), EMPTY_RULES)).toEqual(named(name, expected));
  });

  it('redacts an absolute URL nested in a relative Location', () => {
    expect(redactHeaders(named('Location', '/login?next=https://ci.test/?token=SECRET'), EMPTY_RULES))
      .toEqual(named('Location', `/login?next=https://ci.test/?token=${REDACTED}`));
  });

  it('applies custom urlParamPatterns to relative URLs', () => {
    const out = redactHeaders(h('/b?build=77'), rules({ urlParamPatterns: ['^build$'] }));
    expect(out).toEqual(h(`/b?build=${REDACTED}`));
  });

  it.each(['/dashboard', '/list?page=2', '3f9c2ab'])('leaves %s unchanged', (value) => {
    expect(redactHeaders(h(value), EMPTY_RULES)).toEqual(h(value));
    expect(redactHeaders(named('Location', value), EMPTY_RULES)).toEqual(named('Location', value));
  });

  it('does not mutate a relative URL input', () => {
    const input = named('Location', '/cb?token=SECRET');
    redactHeaders(input, EMPTY_RULES);
    expect(input).toEqual(named('Location', '/cb?token=SECRET'));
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
});
