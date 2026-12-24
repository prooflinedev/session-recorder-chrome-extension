import { describe, expect, it } from 'vitest';
import type { NetRequestPayload } from '@/lib/session/types';
import { REDACTED } from './redaction';
import { hideAnswer, TypedValues } from './typed';

const T = 1_000_000;
/** What was typed, and left in its field. */
function typed(...values: string[]): TypedValues {
  const all = new TypedValues();
  all.add(values.map((value) => ({ value, settled: true })), T);
  return all;
}
const SOON = T + 500;
const LATER = T + 3_600_000;
const hide = (text: string, ...values: string[]) => values.reduce((out, value) => out.replaceAll(value, REDACTED), text);

describe('what was typed into a private field', () => {
  it.each([
    ['jane@x.com', '/track?a=jane%40x.com&b=jane@x.com', 'jane%40x.com', 'jane@x.com'],
    ['jane@x.com', '/login?next=%2Fa%3Fu%3Djane%2540x.com', 'jane%2540x.com'],
    ['demo-person.example', 'https://demo-person.example/.well-known/did?name=_a.demo-person.example', 'demo-person.example'],
    ['@demo-person.example', '{"handle":"Demo-Person.example"}', 'Demo-Person.example'],
    ['hunter2', '{"p":"hunter2","m":"Wrong password hunter2 for you"}', 'hunter2'],
    ['a "b" c1', JSON.stringify({ p: 'a "b" c1', q: JSON.stringify(['a "b" c1']) }), 'a \\\\\\"b\\\\\\" c1', 'a \\"b\\" c1'],
    ['pass word+1', '/x?p=pass+word%2B1&q=pass%20word%2B1', 'pass+word%2B1', 'pass%20word%2B1'],
    ["O'Neil <3>", '<b>O&#39;Neil &lt;3&gt;</b>', 'O&#39;Neil &lt;3&gt;'],
    ['Zoë-99', '{"n":"Zo\\u00eb-99","m":"/Zo%c3%ab-99/"}', 'Zo\\u00eb-99', 'Zo%c3%ab-99'],
    ['Jane Doe', 'name=Jane+Doe&m=Dear Jane Doe,', 'Jane+Doe', 'Jane Doe'],
    ['4111 1111 1111 1111', 'number=4111111111111111&n=4111-1111-1111-1111', '4111111111111111', '4111-1111-1111-1111'],
    ['0170 1234567', '{"to":"+491701234567"}', '491701234567'],
    ['first line 1\r\nsecond line 2', '{"t":"first line 1\\nsecond line 2"}', 'first line 1', 'second line 2'],
  ])('is taken out wherever it stands: %j in %s', (value, text, ...found) => {
    expect(typed(value).clean(text, LATER)).toBe(hide(text, ...found));
  });

  it.each([
    ['/search?q=admin&page=2', '/search?q=«redacted»&page=2'],
    ['/a?next=%2Fb%3Fq%3Dadmin%26x%3D1', '/a?next=%2Fb%3Fq%3D«redacted»%26x%3D1'],
    ['q=Admin', 'q=«redacted»'],
    ['{"user":"admin","list":["admin","x"]}', '{"user":"«redacted»","list":["«redacted»","x"]}'],
    ['{"data":"{\\"user\\":\\"admin\\"}"}', '{"data":"{\\"user\\":\\"«redacted»\\"}"}'],
    ['<user>admin</user>', '<user>«redacted»</user>'],
    ['login:admin\nx:1', 'login:«redacted»\nx:1'],
    ['admin', '«redacted»'],
  ])('is taken out where it is a whole value, if it is an ordinary word: %s', (text, expected) => {
    expect(typed('admin').clean(text, LATER)).toBe(expected);
  });

  it('can be two characters when each one is a syllable or a word', () => {
    const text = '{"who":"王伟","all":["王伟大"],"url":"https://a.test/u/%E7%8E%8B%E4%BC%9F/x"}';
    expect(typed('王伟').clean(text, LATER)).toBe(text.replace('"王伟"', `"${REDACTED}"`).replace('%E7%8E%8B%E4%BC%9F', REDACTED));
  });

  it.each([
    ['https://a.test/users/alice/exists', 'https://a.test/users/«redacted»/exists'],
    ['https://a.test/@Alice?tab=1', 'https://a.test/@«redacted»?tab=1'],
    ['<a href="/alice">', '<a href="/«redacted»">'],
    ['/login?next=%2Falice%2Fnew', '/login?next=%2F«redacted»%2Fnew'],
  ])('is taken out where it is a part of a path: %s', (text, expected) => {
    expect(typed('alice').clean(text, LATER)).toBe(expected);
  });

  it.each([
    ['admin', 'https://admin.a.test/admin/users?tab=admins'],
    ['admin', '{"admin":true,"title":"The admin page"}'],
    ['admin', '{"\\"admin\\"":1}'],
    ['alice', 'https://alice.a.test/malice/alice-springs?alice=1'],
    ['alice', 'https://alice/x'],
    ['alice', 'Alice signed in'],
  ])('stays where it only is a part of something else: %s in %s', (value, text) => {
    expect(typed(value).clean(text, LATER)).toBe(text);
  });

  it('is taken out of a message that comes right after it, also an ordinary word', () => {
    const all = typed('alice');
    expect(all.clean('No account for Alice! Alice. malice alice-springs alice.a.test', SOON)).toBe(`No account for ${REDACTED}! ${REDACTED}. malice alice-springs alice.a.test`);
    expect(typed('admin').clean('The admin page', SOON)).toBe('The admin page');
    const page = `<p>alice</p> alice ${'x'.repeat(5000)}`;
    expect(all.clean(page, SOON)).toBe(page.replace('<p>alice', `<p>${REDACTED}`));
  });

  it('keeps JSON readable when it is a number', () => {
    const all = typed('123456', '0170 1234567');
    const text = '{"otp":123456,"list":[123456, 1],"n":1234567,"s":"123456","f":123456.5,"phone":491701234567}';
    expect(JSON.parse(all.clean(text, LATER))).toEqual({ otp: REDACTED, list: [REDACTED, 1], n: 1234567, s: REDACTED, f: 123456.5, phone: REDACTED });
  });

  it('is looked for only a few seconds when it is a short number', () => {
    const all = typed('737', '4711');
    expect(all.clean('/x?pin=4711&n=737&w=7370', SOON)).toBe(`/x?pin=${REDACTED}&n=${REDACTED}&w=7370`);
    expect(all.clean('{"width":737}', LATER)).toBe('{"width":737}');
  });

  it.each(['', '  ', 'x', '12'])('is ignored when it is too short to tell anything: %j', (value) => {
    expect(typed(value).clean('{"a":"x","b":12,"c":"","d":"  "}', SOON)).toBe('{"a":"x","b":12,"c":"","d":"  "}');
  });

  it('is quick to find in a large text', () => {
    const all = typed(...Array.from({ length: 60 }, (_, i) => `person-${i}@mail${i}.example`), 'admin', 'hunter2', '0170 1234567');
    const text = JSON.stringify(Array.from({ length: 60_000 }, (_, i) => ({ id: i, name: `Item ${i}`, tag: 'x', mail: `somebody-${i}@elsewhere.example` })));
    const started = performance.now();
    expect(all.clean(text, LATER)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe('what is being typed', () => {
  function typing(...values: string[]) {
    const all = new TypedValues();
    values.forEach((value, i) => all.add([{ value, settled: false }], T + i * 100));
    return all;
  }

  it('is taken out of requests that send it on the way', () => {
    const all = typing('a', 'al', 'ali');
    expect(all.clean('/find?q=ali&s=al&t=a', T + 300)).toBe(`/find?q=${REDACTED}&s=${REDACTED}&t=a`);
    expect(all.clean('/find?q=ali', T - 5000)).toBe('/find?q=ali');
  });

  it('is forgotten soon after it changed, but not while it stays in the field', () => {
    const all = typing('al', 'alice');
    expect(all.clean('/find?q=al&r=alice', T + 60_000)).toBe(`/find?q=al&r=${REDACTED}`);
  });

  it('is taken out of an answer to an earlier request', () => {
    expect(typing('alice').clean('q=alice', T - 5000, T + 100)).toBe(`q=${REDACTED}`);
  });

  it('tells a request for suggestions', () => {
    const all = typing('ali');
    expect(all.typing('/find?q=ali', T + 300)).toBe(true);
    expect(all.typing('/find?q=bob', T + 300)).toBe(false);
    all.add([{ value: 'ali', settled: true }], T + 1000);
    expect(all.typing('/find?q=ali', T + 900)).toBe(true);
    expect(all.typing('/login?q=ali', T + 1100)).toBe(false);
  });

  it.each([
    // One letter brings a list already.
    ['d', 'https://a.test/find?q=d&limit=8'],
    ['d', 'https://a.test/graphql\n{"variables":{"prefix":"D"}}'],
    ['d', 'https://a.test/users?name=ilike.d%25&limit=8'],
    ['@', 'https://a.test/find?q=%40'],
    ['王', 'https://a.test/find?q=%E7%8E%8B'],
    ['al', 'https://a.test/find/al'],
    ['al', 'https://a.test/users?name=ilike.%25al%25'],
    ['ali', 'https://a.test/find\n{"query":"{ actors(filter: \\"name:ali*\\") { handle } }"}'],
    ['search', 'https://a.test/find?q=search'],
    ['017', 'https://a.test/customers?phone=017'],
    ['0171', 'https://a.test/customers\n{"phone":"0171"}'],
  ])('tells that a request asks for suggestions for %j: %s', (value, request) => {
    expect(typing(value).typing(request, T + 300)).toBe(true);
  });

  it.each([
    ['d', 'https://d.test/d/find?v=2&q=de\n{"d":1}'],
    ['al', 'https://al.test/final?q=alto'],
    ['search', 'https://a.test/search?q=bob'],
    ['1', 'https://a.test/find?page=1'],
    ['12', 'https://a.test/find?q=123&v=1.12'],
    // The answer to a code says what is wrong with it.
    ['123456', 'https://a.test/verify\n{"code":"123456"}'],
    ['123456', 'https://a.test/verify\nsmsCode=123456&v=1'],
  ])('tells that a request is about something else than %j: %s', (value, request) => {
    expect(typing(value).typing(request, T + 300)).toBe(false);
  });
});

it('gives everything back for a restart, and forgets it at the end', () => {
  const all = typed('hunter2');
  const again = new TypedValues();
  again.restore(all.settled);
  expect(again.clean('hunter2', LATER)).toBe(REDACTED);
  all.clear();
  expect(all.settled).toEqual([]);
  expect(all.clean('hunter2', SOON)).toBe('hunter2');
});

it('tells when there is something new to keep', () => {
  const all = new TypedValues();
  expect(all.add([{ value: 'hunter2', settled: false }], T)).toBe(false);
  expect(all.add([{ value: 'hunter2', settled: true }], T)).toBe(true);
  expect(all.add([{ value: 'hunter2', settled: true }], T + 1)).toBe(false);
});

it('keeps the newest of very many values', () => {
  const all = new TypedValues();
  for (let i = 0; i < 1000; i++) all.add([{ value: `value-${i}`, settled: true }], T);
  expect(all.settled.length).toBeLessThanOrEqual(200);
  expect(all.clean('value-999', LATER)).toBe(REDACTED);
});

describe('an event', () => {
  it('has no typed text in it, but keeps what says what it is', () => {
    const all = typed('document', 'hunter2');
    const payload: NetRequestPayload = {
      requestId: 'document', method: 'GET', url: 'https://a.test/document?p=hunter2', resourceType: 'document', status: 200,
      requestHeaders: [{ name: 'x-a', value: 'hunter2' }], responseHeaders: [], responseBody: { present: true, mime: 'text/plain', text: 'document' },
    };
    expect(all.cleanEvent('net-request', payload, LATER)).toEqual({
      ...payload, url: `https://a.test/${REDACTED}?p=${REDACTED}`, requestHeaders: [{ name: 'x-a', value: REDACTED }],
      responseBody: { present: true, mime: 'text/plain', text: REDACTED },
    });
    expect(all.cleanEvent('console', { level: 'log', text: 'x', args: ['hunter2', 'x'] }, LATER)).toEqual({ level: 'log', text: 'x', args: [REDACTED, 'x'] });
  });

  it('is cleaned of what was typed between a request and its answer', () => {
    const all = new TypedValues();
    all.add([{ value: 'alice', settled: false }], T);
    all.add([{ value: 'alicia', settled: false }], T + 100);
    const payload: NetRequestPayload = { requestId: '1', method: 'GET', url: '/x?q=alice', requestHeaders: [], responseHeaders: [], timing: { startedAt: T + 50 } };
    expect(all.cleanEvent('net-request', payload, T + 60_000).url).toBe(`/x?q=${REDACTED}`);
  });

  it('is not changed when it holds the words of the person who records', () => {
    expect(typed('hunter2').cleanEvent('note', { text: 'hunter2 does not work' }, LATER)).toEqual({ text: 'hunter2 does not work' });
  });
});

describe('an answer with suggestions', () => {
  it('keeps only its structure', () => {
    expect(JSON.parse(hideAnswer('{"actors":[{"handle":"alice.a.test","new":true,"n":12,"x":null}]}'))).toEqual({
      actors: [{ handle: REDACTED, new: true, n: REDACTED, x: null }],
    });
    expect(hideAnswer('<li>alice</li>')).toBe(REDACTED);
    expect(hideAnswer('')).toBe('');
  });
});
