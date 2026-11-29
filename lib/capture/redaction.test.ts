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

// G3 — issue #97: `;` is a query/form separator as well as `&`.
describe('G3: semicolon-separated parameters (issue #97)', () => {
  it('masks a sensitive URL param after ; while keeping & siblings', () => {
    const input = 'https://idp.example/cb?a=1;token=SECRET&b=2';
    expect(redactUrl(input, EMPTY_RULES)).toBe(
      `https://idp.example/cb?a=1;token=${REDACTED}&b=2`,
    );
  });

  it('masks every sensitive URL param after ; and preserves mixed separators', () => {
    const input = 'https://x.example/p?a=1;secret=S1;access_token=S2&b=2';
    expect(redactUrl(input, EMPTY_RULES)).toBe(
      `https://x.example/p?a=1;secret=${REDACTED};access_token=${REDACTED}&b=2`,
    );
  });

  it('masks a sensitive URL param after a bare flag separated by ;', () => {
    const input = 'https://x.example/p?flag;a=1;token=S&b=2';
    expect(redactUrl(input, EMPTY_RULES)).toBe(
      `https://x.example/p?flag;a=1;token=${REDACTED}&b=2`,
    );
  });

  it('masks a form field after ; by mime type', () => {
    const input = 'a=1;token=TOK';
    expect(redactBody(input, 'application/x-www-form-urlencoded', EMPTY_RULES)).toEqual({
      text: `a=1;token=${REDACTED}`,
      redacted: true,
    });
  });

  it('masks a form field after ; by shape sniffing (no mime)', () => {
    const input = 'a=1;secret=S';
    expect(redactBody(input, undefined, EMPTY_RULES)).toEqual({
      text: `a=1;secret=${REDACTED}`,
      redacted: true,
    });
  });

  it('keeps a sensitive key containing ; masked (splitter regression guard)', () => {
    expect(redactUrl('https://x.example/?token;foo=SECRET', EMPTY_RULES)).toBe(
      `https://x.example/?token;foo=${REDACTED}`,
    );
    expect(redactBody('secret;z=SECRET', undefined, EMPTY_RULES).text).toBe(
      `secret;z=${REDACTED}`,
    );
  });

  it('a semicolon inside a form value does not disable masking of a later & param', () => {
    expect(redactBody('note=hello;world&token=SECRET', undefined, EMPTY_RULES).text).toBe(
      `note=hello;world&token=${REDACTED}`,
    );
  });

  it('a # inside a form value does not disable masking of a later ; field', () => {
    expect(redactBody('color=#fff;token=SECRET', undefined, EMPTY_RULES).text).toBe(
      `color=#fff;token=${REDACTED}`,
    );
  });

  it('shape sniffing treats a ; body as a form even when an earlier value contains #', () => {
    // The old &-only regex rejected `#` in any part, so a body like this leaked
    // the token after `;` whenever no mime type was declared.
    const input = 'q=report#frag;token=SECRET;page=2';
    expect(redactBody(input, undefined, EMPTY_RULES)).toEqual({
      text: `q=report#frag;token=${REDACTED};page=2`,
      redacted: true,
    });
  });

  it('preserves a scroll-to-text directive while masking a ; param', () => {
    const out = redactUrl('https://x.example/p?a=1;token=S#:~:text=foo;bar', EMPTY_RULES);
    expect(out).toBe(`https://x.example/p?a=1;token=${REDACTED}#:~:text=foo;bar`);
  });

  it('reports redacted=false when no ; -separated field matches', () => {
    const out = redactBody('a=1;b=2', 'application/x-www-form-urlencoded', EMPTY_RULES);
    expect(out).toEqual({ text: 'a=1;b=2', redacted: false });
  });

  it('masks ; -separated params inside free-text URLs', () => {
    const input = 'Fetch at "https://x.example/cb?a=1;token=S" failed';
    expect(redactUrlsInText(input, EMPTY_RULES)).toBe(
      `Fetch at "https://x.example/cb?a=1;token=${REDACTED}" failed`,
    );
  });

  it('G3/ReDoS: long ;a= runs complete linearly on both matching and failed-match inputs', () => {
    const variants = [
      // Security-review reproducer: the trailing space forces a failed match,
      // which is where the old backtracking regex spent seconds.
      { input: 'a=' + ';a='.repeat(24) + ' ', matches: false },
      // Same long run that does match, with a sensitive value at the end: it
      // must be masked without leaking and without re-encoding separators.
      { input: 'a=' + ';a='.repeat(24) + ';token=SECRET', matches: true },
    ];
    for (const { input, matches } of variants) {
      const started = Date.now();
      let out: { text: string; redacted: boolean } | undefined;
      expect(() => {
        out = redactBody(input, undefined, EMPTY_RULES);
      }).not.toThrow();
      expect(Date.now() - started).toBeLessThan(200);
      if (matches) {
        expect(out).toEqual({
          text: `a=${';a='.repeat(24)};token=${REDACTED}`,
          redacted: true,
        });
        expect(out!.text).not.toContain('SECRET');
      } else {
        expect(out).toEqual({ text: input, redacted: false });
      }
    }
  }, 20000);
});

// G3 — PR #100 evidence-fidelity regression: taint from a bare sensitive name
// must cross only `;`, never `&`, and must be spent on exactly one following part.
describe('G3: bare-name taint scope (PR #100 regression)', () => {
  it('leaves a benign form field after & literal when a bare sensitive name precedes it', () => {
    expect(redactBody('token&note=hello&page=2', undefined, EMPTY_RULES)).toEqual({
      text: 'token&note=hello&page=2',
      redacted: false,
    });
  });

  it('leaves a benign URL param after & literal when a bare sensitive name precedes it', () => {
    const url = 'https://x.example/p?token&redirect=%2Fhome&page=2';
    expect(redactUrl(url, EMPTY_RULES)).toBe(url);
  });

  it('still masks token=SECRET after & and keeps the benign form field literal', () => {
    expect(redactBody('token=SECRET&note=hello&page=2', undefined, EMPTY_RULES)).toEqual({
      text: `token=${REDACTED}&note=hello&page=2`,
      redacted: true,
    });
  });

  it('still masks token=SECRET in a URL after & and keeps the benign param literal', () => {
    expect(redactUrl('https://x.example/p?token=SECRET&redirect=%2Fhome', EMPTY_RULES)).toBe(
      `https://x.example/p?token=${REDACTED}&redirect=%2Fhome`,
    );
  });

  it('masks a ; -carried value only on the next = part and leaves the following ; part literal', () => {
    expect(redactUrl('https://x.example/p?token;redirect=SECRET;page=2', EMPTY_RULES)).toBe(
      `https://x.example/p?token;redirect=${REDACTED};page=2`,
    );
    expect(redactBody('token;redirect=SECRET;page=2', undefined, EMPTY_RULES)).toEqual({
      text: `token;redirect=${REDACTED};page=2`,
      redacted: true,
    });
  });

  it('spends the taint on one part so a later ; field stays literal', () => {
    expect(redactUrl('https://x.example/p?token;foo;safe=KEEPME', EMPTY_RULES)).toBe(
      'https://x.example/p?token;foo;safe=KEEPME',
    );
    expect(redactBody('token;foo;safe=KEEPME', undefined, EMPTY_RULES)).toEqual({
      text: 'token;foo;safe=KEEPME',
      redacted: false,
    });
  });

  it('still masks a sensitive value carried across a single ; from a bare name', () => {
    expect(redactUrl('https://x.example/p?token;note=SECRET', EMPTY_RULES)).toBe(
      `https://x.example/p?token;note=${REDACTED}`,
    );
    expect(redactBody('token;note=SECRET', undefined, EMPTY_RULES)).toEqual({
      text: `token;note=${REDACTED}`,
      redacted: true,
    });
  });
});
