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

describe('redactBody — multipart/form-data', () => {
  it('redacts secret fields while preserving ordinary fields and boundaries', () => {
    const boundary = '----WebKitFormBoundarySynth123';
    const input = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="username"',
      '',
      'alice',
      `--${boundary}`,
      'Content-Disposition: form-data; name="password"',
      '',
      'synthetic-pass-123',
      `--${boundary}`,
      'Content-Disposition: form-data; name="api_key"',
      '',
      'synthetic-key-456',
      `--${boundary}`,
      'Content-Disposition: form-data; name="note"',
      '',
      'ordinary comment',
      `--${boundary}--`,
      '',
    ].join('\r\n');

    const { text, redacted } = redactBody(
      input,
      `multipart/form-data; boundary=${boundary}`,
      EMPTY_RULES,
    );

    expect(redacted).toBe(true);
    expect(text).not.toContain('synthetic-pass-123');
    expect(text).not.toContain('synthetic-key-456');
    expect(text).toBe(
      [
        `--${boundary}`,
        'Content-Disposition: form-data; name="username"',
        '',
        'alice',
        `--${boundary}`,
        'Content-Disposition: form-data; name="password"',
        '',
        REDACTED,
        `--${boundary}`,
        'Content-Disposition: form-data; name="api_key"',
        '',
        REDACTED,
        `--${boundary}`,
        'Content-Disposition: form-data; name="note"',
        '',
        'ordinary comment',
        `--${boundary}--`,
        '',
      ].join('\r\n'),
    );
  });

  it('preserves file upload parts with non-secret field names even if filename looks sensitive', () => {
    const boundary = '----BoundaryFile789';
    const input = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="token"',
      '',
      'synthetic-token-abc',
      `--${boundary}`,
      'Content-Disposition: form-data; name="attachment"; filename="password-reset-steps.txt"',
      'Content-Type: text/plain',
      '',
      'step 1: open settings',
      `--${boundary}--`,
      '',
    ].join('\r\n');

    const { text, redacted } = redactBody(
      input,
      `multipart/form-data; boundary=${boundary}`,
      EMPTY_RULES,
    );

    expect(redacted).toBe(true);
    expect(text).not.toContain('synthetic-token-abc');
    expect(text).toContain('step 1: open settings');
    expect(text).toContain('filename="password-reset-steps.txt"');
  });

  it('supports quoted and case-insensitive boundary parameters', () => {
    const boundary = '----Quoted;Boundary=42';
    const input = [
      `--${boundary}`,
      'content-disposition: form-data; name="access_token"',
      '',
      'synthetic-tok-99',
      `--${boundary}--`,
    ].join('\r\n');

    const { text, redacted } = redactBody(
      input,
      `MULTIPART/FORM-DATA; charset=utf-8; Boundary="${boundary}"`,
      EMPTY_RULES,
    );

    expect(redacted).toBe(true);
    expect(text).not.toContain('synthetic-tok-99');
    expect(text).toContain(`--${boundary}\r\ncontent-disposition: form-data; name="access_token"\r\n\r\n${REDACTED}\r\n--${boundary}--`);
  });

  it('supports LF line endings and custom bodyKeyPatterns', () => {
    const boundary = '----LfBoundary';
    const input = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="user_pin"',
      '',
      'synthetic-pin-0000',
      `--${boundary}`,
      'Content-Disposition: form-data; name="city"',
      '',
      'oslo',
      `--${boundary}--`,
    ].join('\n');

    const { text, redacted } = redactBody(
      input,
      `multipart/form-data; boundary=${boundary}`,
      rules({ bodyKeyPatterns: ['pin'] }),
    );

    expect(redacted).toBe(true);
    expect(text).not.toContain('synthetic-pin-0000');
    expect(text).toBe(
      [
        `--${boundary}`,
        'Content-Disposition: form-data; name="user_pin"',
        '',
        REDACTED,
        `--${boundary}`,
        'Content-Disposition: form-data; name="city"',
        '',
        'oslo',
        `--${boundary}--`,
      ].join('\n'),
    );
  });

  it('redacts nested secrets inside JSON parts of a multipart body', () => {
    const boundary = '----JsonPartBoundary';
    const input = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="metadata"',
      'Content-Type: application/json',
      '',
      '{"user":"alice","clientSecret":"synthetic-secret-xyz"}',
      `--${boundary}`,
      'Content-Disposition: form-data; name="upload"; filename="payload.json"',
      'Content-Type: application/json',
      '',
      '{"example":"keep file upload untouched"}',
      `--${boundary}--`,
      '',
    ].join('\r\n');

    const { text, redacted } = redactBody(
      input,
      `multipart/form-data; boundary=${boundary}`,
      EMPTY_RULES,
    );

    expect(redacted).toBe(true);
    expect(text).not.toContain('synthetic-secret-xyz');
    expect(text).toContain(`"clientSecret": "${REDACTED}"`);
    expect(text).toContain('{"example":"keep file upload untouched"}');
  });

  it('sniffs multipart/form-data when boundary is omitted from mime or mime is undefined', () => {
    const boundary = '----SniffedBoundary';
    const input = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="secret"',
      '',
      'synthetic-secret-1',
      `--${boundary}--`,
      '',
    ].join('\r\n');

    const fromNoMime = redactBody(input, undefined, EMPTY_RULES);
    expect(fromNoMime.redacted).toBe(true);
    expect(fromNoMime.text).not.toContain('synthetic-secret-1');
    expect(fromNoMime.text).toContain(REDACTED);

    const fromBareMime = redactBody(input, 'multipart/form-data', EMPTY_RULES);
    expect(fromBareMime.redacted).toBe(true);
    expect(fromBareMime.text).not.toContain('synthetic-secret-1');
  });

  it('leaves multipart bodies without matching secret fields unchanged', () => {
    const boundary = '----CleanBoundary';
    const input = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="title"',
      '',
      'Bug report',
      `--${boundary}--`,
      '',
    ].join('\r\n');

    const { text, redacted } = redactBody(
      input,
      `multipart/form-data; boundary=${boundary}`,
      EMPTY_RULES,
    );

    expect(redacted).toBe(false);
    expect(text).toBe(input);
  });

  it('handles boundaries with regex metacharacters, "json" in boundary, and preambles', () => {
    const boundary = '---json+part.boundary$1';
    const input = [
      'MIME preamble ignored by parsers',
      `--${boundary}`,
      'Content-Disposition: form-data; name="password"',
      '',
      'synthetic-pass-regex',
      `--${boundary}`,
      'Content-Disposition: form-data; name="plain"',
      '',
      'keep me',
      `--${boundary}--`,
    ].join('\r\n');

    const { text, redacted } = redactBody(
      input,
      `multipart/form-data; boundary="${boundary}"`,
      EMPTY_RULES,
    );

    expect(redacted).toBe(true);
    expect(text).not.toContain('synthetic-pass-regex');
    expect(text).toContain(`name="password"\r\n\r\n${REDACTED}\r\n--${boundary}`);
    expect(text).toContain('keep me');
  });

  it('masks a secret in a truncated multipart body and avoids splitting on boundary prefixes inside values', () => {
    const boundary = 'X';
    const truncated = `--${boundary}\r\nContent-Disposition: form-data; name="api_key"\r\n\r\nsynthetic-abc123`.slice(
      0,
      -3,
    );
    const resTruncated = redactBody(
      truncated,
      `multipart/form-data; boundary=${boundary}`,
      EMPTY_RULES,
    );
    expect(resTruncated.redacted).toBe(true);
    expect(resTruncated.text).not.toContain('synthetic-abc');
    expect(resTruncated.text).toContain(REDACTED);

    const prefixValue = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="note"',
      '',
      `contains --${boundary}123 inside text`,
      `--${boundary}`,
      'Content-Disposition: form-data; name="password"',
      '',
      'synthetic-pass-x',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const resPrefix = redactBody(
      prefixValue,
      `multipart/form-data; boundary=${boundary}`,
      EMPTY_RULES,
    );
    expect(resPrefix.redacted).toBe(true);
    expect(resPrefix.text).toContain(`contains --${boundary}123 inside text`);
    expect(resPrefix.text).not.toContain('synthetic-pass-x');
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
