import { describe, expect, it } from 'vitest';
import {
  decodeMappings,
  displaySource,
  frameUrls,
  originalPositionFor,
  parseFrame,
  parseSourceMap,
  symbolicateStack,
  type SourceMap,
} from './sourcemap';
import { DEMO_MAP } from '@/lib/fixtures/demo-sourcemap';

const APP = 'http://localhost:8000/app.min.js';

function demoMap(): SourceMap {
  const map = parseSourceMap(DEMO_MAP);
  if (!map) throw new Error('demo map did not parse');
  return map;
}

describe('decodeMappings', () => {
  it('decodes relative VLQ fields across segments and lines', () => {
    // AAAA = [0,0,0,0]; CAAC = [+1,0,0,+1]; ;ACAE = next line [0,+1,0,+2].
    expect(decodeMappings('AAAA,CAAC;ACAE')).toEqual([
      [[0, 0, 0, 0], [1, 0, 0, 1]],
      [[0, 1, 0, 3]],
    ]);
  });

  it('decodes negative and multi-digit values and name indexes', () => {
    // gBAAgBA = [16,0,0,16,0]; then D = -1 column.
    expect(decodeMappings('gBAAgBA,DAAD')).toEqual([[[15, 0, 0, 15], [16, 0, 0, 16, 0]]]);
  });

  it.each(['A!AA', 'AA', 'g', 'AAAAAA'])('rejects malformed mappings %s', (mappings) => {
    expect(decodeMappings(mappings)).toBeUndefined();
  });
});

describe('parseSourceMap', () => {
  it('keeps paths, names and mappings but never the embedded source code', () => {
    const map = demoMap();
    expect(map.sources).toEqual([
      'src/cart/Cart.ts',
      'src/checkout/CheckoutButton.ts',
      'src/main.ts',
    ]);
    expect(JSON.stringify(map)).not.toContain('original source');
  });

  it.each([
    ['index maps', { version: 3, sections: [] }],
    ['other versions', { ...DEMO_MAP, version: 2 }],
    ['non-string sources', { ...DEMO_MAP, sources: [1] }],
    ['out-of-range source indexes', { ...DEMO_MAP, sources: [] }],
    ['out-of-range name indexes', { ...DEMO_MAP, names: [] }],
    ['non-objects', 'not a map'],
  ])('rejects %s', (_label, json) => {
    expect(parseSourceMap(json)).toBeUndefined();
  });

  it('joins sourceRoot', () => {
    const map = parseSourceMap({ version: 3, sourceRoot: '/app/', sources: ['a.ts'], mappings: 'AAAA' });
    expect(map?.sources).toEqual(['/app/a.ts']);
  });
});

describe('displaySource', () => {
  it.each([
    ['', 'webpack://shop/./src/a.ts', 'src/a.ts'],
    ['', 'webpack:///src/a.ts', 'src/a.ts'],
    ['', '../../src/a.ts', 'src/a.ts'],
    ['', './a.ts', 'a.ts'],
    ['src', 'a.ts', 'src/a.ts'],
    ['', 'https://cdn.test/lib.js', 'https://cdn.test/lib.js'],
    ['', '', ''],
  ])('root %j source %j -> %j', (root, source, expected) => {
    expect(displaySource(root, source)).toBe(expected);
  });
});

describe('originalPositionFor', () => {
  it('maps a 1-based generated position to the segment at or before it', () => {
    // Column 75 is `e.coupon.percentOff`: Cart.ts line 7.
    expect(originalPositionFor(demoMap(), 1, 75)).toEqual({
      source: 'src/cart/Cart.ts',
      line: 7,
      column: 33,
    });
  });

  it('returns undefined for unmapped lines and columns before the first segment', () => {
    expect(originalPositionFor(demoMap(), 2, 1)).toBeUndefined();
    expect(originalPositionFor(demoMap(), 1, 1)).toBeUndefined();
  });
});

describe('parseFrame', () => {
  it.each([
    ['    at n (https://x.test/a.js:1:75)', { indent: '    ', label: 'n', url: 'https://x.test/a.js', line: 1, column: 75 }],
    ['    at https://x.test/a.js:3:4', { indent: '    ', url: 'https://x.test/a.js', line: 3, column: 4 }],
    ['  at async HTMLButtonElement.<anonymous> (http://x.test/a.js:1:2)', {
      indent: '  ', label: 'async HTMLButtonElement.<anonymous>', url: 'http://x.test/a.js', line: 1, column: 2,
    }],
  ])('parses %s', (text, frame) => {
    expect(parseFrame(text)).toEqual(frame);
  });

  it.each([
    '    at n (https://x.test/a.js:1)',
    '    at eval (eval at run (https://x.test/a.js:1:2), <anonymous>:1:1)',
    '    at chrome-extension://abc/content.js:1:2',
    'TypeError: boom',
  ])('leaves frames it cannot map: %s', (text) => {
    expect(parseFrame(text)).toBeUndefined();
  });
});

describe('symbolicateStack', () => {
  const mapFor = (url: string) => (url === APP ? demoMap() : undefined);

  it('resolves an exception stack recorded from the demo shop', () => {
    const stack = [
      `    at n (${APP}:1:75)`,
      `    at r (${APP}:1:154)`,
      `    at <anonymous> (${APP}:1:432)`,
    ].join('\n');
    expect(symbolicateStack(stack, mapFor)).toBe([
      '    at applyCoupon (src/cart/Cart.ts:7:33)',
      '    at handleCheckout (src/checkout/CheckoutButton.ts:4:17)',
      '    at <anonymous> (src/main.ts:4:70)',
    ].join('\n'));
  });

  it('resolves the frames embedded in console.error text and drops the message', () => {
    const text = [
      'Error: Inventory service returned a stale price',
      `    at o (${APP}:1:253)`,
      `    at HTMLButtonElement.<anonymous> (${APP}:1:499)`,
    ].join('\n');
    expect(symbolicateStack(text, mapFor)).toBe([
      '    at handleWarning (src/checkout/CheckoutButton.ts:9:17)',
      '    at HTMLButtonElement.<anonymous> (src/main.ts:5:66)',
    ].join('\n'));
  });

  it('keeps frames from scripts without a map as recorded', () => {
    const vendor = '    at x (https://cdn.test/vendor.js:1:10)';
    expect(symbolicateStack(`    at n (${APP}:1:75)\n${vendor}`, mapFor)).toBe(
      `    at n (src/cart/Cart.ts:7:33)\n${vendor}`,
    );
  });

  it('keeps async markers when the caller names the function', () => {
    const stack = `    at async n (${APP}:1:75)\n    at r (${APP}:1:154)`;
    expect(symbolicateStack(stack, mapFor)?.split('\n')[0]).toBe(
      '    at async applyCoupon (src/cart/Cart.ts:7:33)',
    );
  });

  it('returns undefined when nothing resolves', () => {
    expect(symbolicateStack('    at x (https://cdn.test/vendor.js:1:10)', mapFor)).toBeUndefined();
    expect(symbolicateStack('no frames here', mapFor)).toBeUndefined();
  });
});

describe('frameUrls', () => {
  it('lists each mappable script once', () => {
    const text = `Error: x\n    at a (${APP}:1:2)\n    at b (${APP}:1:3)\n    at c (https://cdn.test/v.js:1:1)`;
    expect(frameUrls(text)).toEqual([APP, 'https://cdn.test/v.js']);
  });
});
