import { describe, expect, it } from 'vitest';
import {
  hostMatcher,
  parseHostPattern,
  stripListedUrlsInText,
} from './metadata-only-hosts';

const ERR = (s: string) =>
  `"${s}" is not a host. Enter a host such as sso.example.com, or *.example.com for its subdomains — no scheme, path, port or other wildcards.`;

it.each([
  ['sso.example.com', 'sso.example.com'],
  ['  SSO.Example.COM ', 'sso.example.com'],
  ['*.Stripe.com', '*.stripe.com'],
  ['bücher.example', 'xn--bcher-kva.example'],
  ['10.0.0.5', '10.0.0.5'],
  ['a_b.corp.example', 'a_b.corp.example'],
])('accepts %s as %s', (input, pattern) =>
  expect(parseHostPattern(input)).toEqual({ pattern }));

it.each([
  'https://sso.example.com', 'sso.example.com/login', 'sso.example.com:8443',
  'sso.*.com', '*example.com', '**.example.com', '*', '*.', '[::1]',
  'example.com.', 'a..b', 'user@example.com', 'exa mple.com', '',
])('refuses %j', (input) =>
  expect(parseHostPattern(input)).toEqual({ error: ERR(input.trim()) }));

describe('hostMatcher', () => {
  const m = hostMatcher(['example.com', '*.stripe.com']);
  it('matches the exact host only, any scheme or port', () => {
    expect(m('https://example.com/a?b=1')).toBe(true);
    expect(m('wss://example.com:8443/ws')).toBe(true);
    expect(m('https://www.example.com/')).toBe(false);
    expect(m('https://example.com./')).toBe(true);
  });
  it('matches subdomains at any depth but not the bare domain', () => {
    expect(m('https://js.stripe.com/v3')).toBe(true);
    expect(m('https://a.b.stripe.com/')).toBe(true);
    expect(m('https://js.stripe.com./v3')).toBe(true);
    expect(m('https://stripe.com/')).toBe(false);
    expect(m('https://notstripe.com/')).toBe(false);
  });
  it('never matches unparsable or host-less URLs, or an empty list', () => {
    expect(m('/relative?x=1')).toBe(false);
    expect(m('blob:https://example.com/uuid')).toBe(false);
    expect(hostMatcher([])('https://example.com/')).toBe(false);
  });
});

it('strips query and fragment of listed URLs in text, keeping stack coordinates', () => {
  const m = hostMatcher(['sso.example.com']);
  expect(stripListedUrlsInText(
    'redirect https://sso.example.com/cb?code=ZQX#s and https://app.test/?q=1',
    m,
  )).toBe('redirect https://sso.example.com/cb and https://app.test/?q=1');
  expect(stripListedUrlsInText(
    '    at f (https://sso.example.com/a.js?v=ZQX:10:5)', m,
  )).toBe('    at f (https://sso.example.com/a.js:10:5)');
});
