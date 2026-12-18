/**
 * Golden-ish tests for the pure Markdown renderer.
 *
 * NOTE: `lib/fixtures/session-builder.ts` is authored by a concurrent task and
 * did not exist when this test was written, so this file builds a small but
 * expressive synthetic session inline (mirroring the fixture shape) so it can
 * run in isolation. The assertions are the ones the task requires: the report
 * renders without throwing, contains the header, a known click's text and an
 * error marker; and `formatClock` formats both `mm:ss` and `h:mm:ss`.
 */

import { describe, expect, it } from 'vitest';
import type {
  AssetMeta,
  Session,
  SessionEvent,
} from '@/lib/session/types';
import { makeDefaultSettings } from '@/lib/session/settings';
import { scoreEvent } from '@/lib/session/events';
import { formatClock, renderManifest, renderReport } from './markdown';
import type { RenderInput } from './markdown';
import { truncateBodies } from './trimmer';

const SESSION_ID = 'sess_test';
const SHOT_ASSET = 'asset_shot_1';
const BODY_ASSET = 'asset_body_1';

let seq = 0;
function ev<E extends SessionEvent>(
  partial: Omit<E, 'id' | 'sessionId' | 'importance'> & { importance?: number },
): SessionEvent {
  const base = {
    id: `evt_${seq++}`,
    sessionId: SESSION_ID,
    importance: scoreEvent({
      type: partial.type,
      tabId: partial.tabId,
      payload: partial.payload,
    } as Parameters<typeof scoreEvent>[0]),
    ...partial,
  };
  return base as SessionEvent;
}

function buildSession(): RenderInput {
  const session: Session = {
    id: SESSION_ID,
    name: 'Checkout flow',
    startedAt: Date.UTC(2026, 6, 5, 12, 0, 0),
    endedAt: Date.UTC(2026, 6, 5, 12, 5, 0),
    initialUrl: 'https://app.example.com/cart',
    tabs: [
      {
        tabId: 1,
        url: 'https://app.example.com/cart',
        title: 'Cart — Example',
        attachedAt: 0,
        role: 'primary',
        attached: true,
      },
    ],
    settings: makeDefaultSettings(),
    status: 'stopped',
    counts: {},
    assetBytes: 2048,
  };

  const events: SessionEvent[] = [
    ev({
      t: 500,
      tabId: 1,
      type: 'nav',
      payload: { url: 'https://app.example.com/cart', title: 'Cart' },
    }),
    ev({
      t: 2000,
      tabId: 1,
      type: 'click',
      payload: {
        descriptor: {
          tag: 'button',
          id: 'checkout',
          text: 'Submit order',
          selector: 'button#checkout',
        },
        modifiers: [],
      },
    }),
    ev({
      t: 2500,
      tabId: 1,
      type: 'input',
      payload: {
        descriptor: { tag: 'input', id: 'coupon', selector: 'input#coupon' },
        value: 'SAVE10',
        redacted: false,
      },
    }),
    ev({
      t: 3000,
      tabId: 1,
      type: 'net-request',
      payload: {
        requestId: 'req1',
        method: 'POST',
        url: 'https://api.example.com/v1/orders',
        status: 500,
        statusText: 'Internal Server Error',
        requestHeaders: [],
        responseHeaders: [],
        requestBody: {
          present: true,
          mime: 'application/json',
          text: '{"cart":"c1"}',
        },
        responseBody: {
          present: true,
          mime: 'application/json',
          text: '{"error":"boom"}',
          assetId: BODY_ASSET,
        },
      },
    }),
    ev({
      t: 3200,
      tabId: 1,
      type: 'error',
      payload: {
        message: 'Order failed: server returned 500',
        origin: 'network',
        stack: 'at submit (checkout.js:42)',
      },
    }),
    ev({
      t: 3500,
      tabId: 1,
      type: 'console',
      payload: { level: 'warn', text: 'retrying order submission', repeat: 3 },
    }),
    ev({
      t: 4000,
      tabId: 1,
      type: 'screenshot',
      payload: {
        assetId: SHOT_ASSET,
        width: 800,
        height: 600,
        trigger: 'error',
        contextText: 'error dialog visible',
      },
    }),
    ev({
      t: 4200,
      tabId: 1,
      type: 'marker',
      payload: { name: 'Bug reproduced here' },
    }),
    ev({
      t: 4500,
      tabId: 1,
      type: 'note',
      payload: { text: 'The 500 only happens with a coupon applied.' },
    }),
    ev({
      t: 5000,
      type: 'voice-segment',
      payload: {
        assetId: 'asset_audio_1',
        tStart: 4800,
        tEnd: 5200,
        transcript: 'And here it crashes.',
      },
    }),
    ev({
      t: 5500,
      tabId: 1,
      type: 'annotation',
      payload: {
        shapes: [
          {
            tool: 'arrow',
            color: '#ff0000',
            strokeWidth: 3,
            from: { x: 0, y: 0 },
            to: { x: 10, y: 10 },
            targetDescriptor: {
              tag: 'div',
              selector: 'div.error',
              text: 'Something went wrong',
            },
          },
          {
            tool: 'text',
            color: '#000',
            strokeWidth: 1,
            text: 'this button',
          },
        ],
        screenshotAssetId: SHOT_ASSET,
        viewport: { w: 800, h: 600 },
      },
    }),
  ];

  const assets: AssetMeta[] = [
    {
      id: SHOT_ASSET,
      sessionId: SESSION_ID,
      kind: 'screenshot',
      mime: 'image/jpeg',
      size: 1500,
    },
    {
      id: BODY_ASSET,
      sessionId: SESSION_ID,
      kind: 'net-body',
      mime: 'application/json',
      size: 42,
    },
  ];

  const paths: Record<string, string> = {
    [SHOT_ASSET]: 'screenshots/001-0004.jpg',
    [BODY_ASSET]: 'network/001-api.example.com-orders.json',
  };

  return {
    session,
    events,
    assets,
    level: 'L0',
    assetPath: (id) => paths[id],
  };
}

describe('formatClock', () => {
  it('formats mm:ss under an hour', () => {
    expect(formatClock(0)).toBe('00:00');
    expect(formatClock(42_000)).toBe('00:42');
    expect(formatClock(62_000)).toBe('01:02');
    expect(formatClock(59 * 60_000 + 59_000)).toBe('59:59');
  });

  it('formats h:mm:ss at or past an hour', () => {
    expect(formatClock(3_600_000)).toBe('1:00:00');
    expect(formatClock(3_661_000)).toBe('1:01:01');
    expect(formatClock(2 * 3_600_000 + 5 * 60_000 + 9_000)).toBe('2:05:09');
  });

  it('clamps negative input to zero', () => {
    expect(formatClock(-1000)).toBe('00:00');
  });
});

describe('renderReport', () => {
  it('renders a full report without throwing', () => {
    const input = buildSession();
    expect(() => renderReport(input)).not.toThrow();
  });

  it('includes the header block', () => {
    const md = renderReport(buildSession());
    expect(md).toContain('# Session Report: Checkout flow');
    expect(md).toContain('**App:**');
    expect(md).toContain('https://app.example.com');
    expect(md).toContain('**Duration:** 05:00');
    expect(md).toContain('### Tabs');
  });

  it('mentions the compiled API spec in the header when present', () => {
    const md = renderReport({
      ...buildSession(),
      openapi: { path: 'openapi.json', endpointCount: 3 },
    });
    expect(md).toContain('**API spec:** `openapi.json`');
    expect(md).toContain('3 endpoint(s)');
  });

  it('omits the API-spec header line when no spec was compiled', () => {
    const md = renderReport(buildSession());
    expect(md).not.toContain('API spec');
    expect(md).not.toContain('openapi.json');
  });

  it("contains a known click's text", () => {
    const md = renderReport(buildSession());
    expect(md).toContain('CLICK "Submit order" (button#checkout, tab 1)');
  });

  it('marks errors loudly with the warning glyph', () => {
    const md = renderReport(buildSession());
    expect(md).toContain('⚠');
    expect(md).toContain('Order failed: server returned 500');
  });

  it('renders nav as a section break with a timestamp', () => {
    const md = renderReport(buildSession());
    expect(md).toMatch(/## \[00:00\] NAV https:\/\/app\.example\.com\/cart/);
  });

  it('renders the network request with method, status and body', () => {
    const md = renderReport(buildSession());
    expect(md).toContain('500 POST /v1/orders');
    expect(md).toContain('{"error":"boom"}');
    expect(md).toContain('## Appendix: Network Index');
  });

  it('fences a body longer than any backtick run inside it', () => {
    // The longest run (four) sits between two shorter ones, so sizing the fence from
    // the first or the last run instead of the longest would fail.
    const body = 'before\n```\n## injected heading\n````\nmore\n```\nafter';
    const input = buildSession();
    const events = input.events.map((e) =>
      e.type === 'net-request' && e.payload.responseBody
        ? ({ ...e, payload: { ...e.payload, responseBody: { present: true, mime: 'text/plain', text: body } } } as SessionEvent)
        : e,
    );
    const lines = renderReport({ ...input, events }).split('\n');
    const start = lines.indexOf(body.split('\n')[0]!) - 1;
    // the longest run inside is 4 backticks, so the fence is 5
    expect(lines[start]).toBe('`````');
    expect(lines.slice(start + 1, start + 1 + body.split('\n').length)).toEqual(body.split('\n'));
    expect(lines[start + 1 + body.split('\n').length]).toBe('`````');
  });

  it('keeps the language tag on a widened fence', () => {
    // A JSON body whose string holds a Markdown code block (three backticks).
    const body = '{"markdown":"```js\\nlet x = 1;\\n```"}';
    const input = buildSession();
    const events = input.events.map((e) =>
      e.type === 'net-request' && e.payload.responseBody
        ? ({ ...e, payload: { ...e.payload, responseBody: { present: true, mime: 'application/json', text: body } } } as SessionEvent)
        : e,
    );
    const lines = renderReport({ ...input, events }).split('\n');
    const at = lines.indexOf(body);
    expect(lines[at - 1]).toBe('````json');
    expect(lines[at + 1]).toBe('````');
  });

  it('widens the fence of a request body too', () => {
    // A JSON request body whose string holds a Markdown code block.
    const reqBody = '{"query":"```sql\\nselect 1;\\n```"}';
    const input = buildSession();
    const events = input.events.map((e) =>
      e.type === 'net-request' && e.payload.requestBody
        ? ({ ...e, payload: { ...e.payload, requestBody: { present: true, mime: 'application/json', text: reqBody } } } as SessionEvent)
        : e,
    );
    const lines = renderReport({ ...input, events }).split('\n');
    const at = lines.indexOf(reqBody);
    expect(at).toBeGreaterThan(0);
    expect(lines[at - 1]).toBe('````json');
    expect(lines[at + 1]).toBe('````');
  });

  it('keeps the usual three-backtick fence for a body without backticks', () => {
    const lines = renderReport(buildSession()).split('\n');
    const at = lines.indexOf('{"error":"boom"}');
    expect(lines[at - 1]).toBe('```json');
    expect(lines[at + 1]).toBe('```');
  });

  // The sample session with its first response body swapped for `responseBody`.
  type ResponseBody = NonNullable<Extract<SessionEvent, { type: 'net-request' }>['payload']['responseBody']>;
  const withResponseBody = (responseBody: ResponseBody): RenderInput => {
    const input = buildSession();
    const events = input.events.map((e) =>
      e.type === 'net-request' && e.payload.responseBody
        ? ({ ...e, payload: { ...e.payload, responseBody } } as SessionEvent)
        : e,
    );
    return { ...input, events };
  };

  it('renders a long Markdown body with many code blocks intact, inside one fence', () => {
    // About 40 KB of Markdown: 300 fenced code blocks, plus one four-backtick run late
    // in the body, so a fence sized from the start of the body would close too early.
    const blocks = Array.from({ length: 300 }, (_, i) =>
      [`## Step ${i}`, '```ts', `const value${i} = ${'x'.repeat(80)};`, '```'].join('\n'),
    );
    blocks.splice(250, 0, '````md\nnested ``` fence\n````');
    const body = blocks.join('\n\n');
    expect(body.length).toBeGreaterThan(30_000);
    const lines = renderReport(withResponseBody({ present: true, mime: 'text/markdown', text: body })).split('\n');
    const bodyLines = body.split('\n');
    const open = lines.indexOf(bodyLines[0]!) - 1;
    expect(lines[open]).toBe('`````');
    expect(lines.slice(open + 1, open + 1 + bodyLines.length)).toEqual(bodyLines);
    expect(lines[open + 1 + bodyLines.length]).toBe('`````');
    // Nothing between the fences can close the block early.
    expect(bodyLines).not.toContain('`````');
  });

  it('closes the fence after a body that was cut off inside a code block', () => {
    // A truncated reply whose last code block never closes.
    const body = '# Notes\n```ts\nconst x = 1;\nconst y = "unfinished';
    const lines = renderReport(
      withResponseBody({ present: true, mime: 'text/markdown', text: body, truncated: true, originalSize: 90_000 }),
    ).split('\n');
    const at = lines.indexOf('# Notes');
    expect(lines[at - 2]).toContain('truncated from');
    expect(lines[at - 1]).toBe('````');
    expect(lines.slice(at, at + 4)).toEqual(body.split('\n'));
    // The report's own fence closes the block, so the rest of the report stays outside it.
    expect(lines[at + 4]).toBe('````');
  });

  it('exports a body trimmed mid-character without a broken character', () => {
    // Export-level trimming (4 KB) lands inside the emoji; the report must not show U+FFFD.
    const text = 'a'.repeat(4 * 1024 - 2) + '😀' + ' and more text after the cap';
    const input = withResponseBody({ present: true, mime: 'text/plain', text });
    const events = truncateBodies(4 * 1024)(input.events, { assetsById: new Map(), settings: makeDefaultSettings() });
    const md = renderReport({ ...input, events });
    expect(md).toContain('truncated from');
    expect(md).toContain('a'.repeat(4 * 1024 - 2));
    expect(md).not.toContain('�');
  });

  it('links included screenshots and annotations', () => {
    const md = renderReport(buildSession());
    expect(md).toContain('![error dialog visible](screenshots/001-0004.jpg)');
    expect(md).toContain('**arrow**');
  });

  it('renders voice segments and markers', () => {
    const md = renderReport(buildSession());
    expect(md).toContain('🎙️');
    expect(md).toContain('And here it crashes.');
    expect(md).toContain('MARKER');
    expect(md).toContain('Bug reproduced here');
  });

  it('renders text selections as SELECT lines with the selector', () => {
    const input = buildSession();
    const events: SessionEvent[] = [
      ev({
        t: 1000,
        tabId: 1,
        type: 'text-select',
        payload: {
          text: 'the selected words',
          descriptor: { tag: 'p', selector: 'p.intro' },
          cleared: false,
        },
      }),
    ];
    const md = renderReport({ ...input, events, assetPath: () => undefined });
    expect(md).toContain('[00:01] SELECT "the selected words" (p.intro, tab 1)');
  });

  it('one-lines multi-line selections and marks truncation', () => {
    const input = buildSession();
    const events: SessionEvent[] = [
      ev({
        t: 2000,
        tabId: 1,
        type: 'text-select',
        payload: {
          text: 'first line\nsecond   line',
          truncated: true,
          cleared: false,
        },
      }),
    ];
    const md = renderReport({ ...input, events, assetPath: () => undefined });
    // No descriptor: no selector parenthetical; whitespace collapsed; ellipsis
    // marks the 500-char cap.
    expect(md).toContain('[00:02] SELECT "first line second line…"\n');
  });

  it('renders a cleared selection without text or selector', () => {
    const input = buildSession();
    const events: SessionEvent[] = [
      ev({ t: 3000, tabId: 1, type: 'text-select', payload: { cleared: true } }),
      ev({ t: 4000, type: 'text-select', payload: { cleared: true } }),
    ];
    const md = renderReport({ ...input, events, assetPath: () => undefined });
    expect(md).toContain('[00:03] SELECT cleared (tab 1)');
    expect(md).toContain('[00:04] SELECT cleared\n');
  });

  it('renders video segments with their span and file link', () => {
    const input = buildSession();
    const events: SessionEvent[] = [
      ev({
        t: 6000,
        type: 'video-segment',
        payload: { assetId: 'asset_video_1', tStart: 6000, tEnd: 12000 },
      }),
    ];
    const md = renderReport({
      ...input,
      events,
      assetPath: (id) =>
        id === 'asset_video_1' ? 'video/001-0006.webm' : undefined,
    });
    expect(md).toContain('🎬 VIDEO segment 00:06–00:12');
    expect(md).toContain('`video/001-0006.webm`');
  });

  it('keeps the video-segment line without a link when its asset is dropped', () => {
    const input = buildSession();
    const events: SessionEvent[] = [
      ev({
        t: 6000,
        type: 'video-segment',
        payload: { tStart: 6000, tEnd: 12000 },
      }),
    ];
    const md = renderReport({ ...input, events, assetPath: () => undefined });
    expect(md).toContain('🎬 VIDEO segment 00:06–00:12');
    expect(md).not.toContain('.webm');
    expect(md).not.toContain('→');
  });

  it('skips screenshots whose asset is not included', () => {
    const input = buildSession();
    const md = renderReport({ ...input, assetPath: () => undefined });
    expect(md).not.toContain('screenshots/001-0004.jpg');
  });

  it('stitches consecutive voice segments into one line with the time span', () => {
    const input = buildSession();
    const events: SessionEvent[] = [
      ev({ t: 5000, type: 'voice-segment', payload: { tStart: 5000, tEnd: 8000, transcript: 'So in this page' } }),
      ev({ t: 8200, type: 'voice-segment', payload: { tStart: 8200, tEnd: 11000, transcript: 'we want a live feed' } }),
      ev({ t: 11200, type: 'voice-segment', payload: { tStart: 11200, tEnd: 33000, transcript: 'as they happen.' } }),
    ];
    const md = renderReport({ ...input, events, assetPath: () => undefined });
    // One stitched blockquote, not three.
    expect(md.match(/🎙️/g)?.length).toBe(1);
    expect(md).toContain('So in this page we want a live feed as they happen.');
    // Time span + total duration at the end.
    expect(md).toContain('(00:05–00:33 · 28s)');
  });

  it('leaves dictated speech to the annotation it produced', () => {
    const input = buildSession();
    const events: SessionEvent[] = [
      ev({ t: 5000, type: 'voice-segment', payload: { tStart: 5000, tEnd: 8000, transcript: 'Before the comment.' } }),
      ev({ t: 8200, type: 'voice-segment', payload: { tStart: 8200, tEnd: 11000, transcript: 'The total is wrong.', dictation: true } }),
      ev({ t: 11200, type: 'voice-segment', payload: { tStart: 11200, tEnd: 14000, transcript: 'After the comment.' } }),
    ];
    const md = renderReport({ ...input, events, assetPath: () => undefined });
    expect(md).toContain('Before the comment. After the comment.');
    expect(md).not.toContain('The total is wrong.');
  });

  it('keeps a lone voice segment as a single anchored line', () => {
    const input = buildSession();
    const events: SessionEvent[] = [
      ev({ t: 1000, tabId: 1, type: 'click', payload: { descriptor: { tag: 'button', text: 'Checkout' }, modifiers: [] } }),
      ev({ t: 5000, type: 'voice-segment', payload: { tStart: 5000, tEnd: 8000, transcript: 'A single remark.' } }),
    ];
    const md = renderReport({ ...input, events, assetPath: () => undefined });
    expect(md).toContain('A single remark.');
    // Not stitched: no time-span suffix on a singleton.
    expect(md).not.toContain('·');
  });
});

describe('renderManifest', () => {
  it('lists every included asset with path, kind and size', () => {
    const md = renderManifest(buildSession());
    expect(md).toContain('# Asset Manifest');
    expect(md).toContain('screenshots/001-0004.jpg');
    expect(md).toContain('screenshot');
    expect(md).toContain('1.5 KB');
    expect(md).toContain('network/001-api.example.com-orders.json');
  });

  it('reports no assets when none are included', () => {
    const input = buildSession();
    const md = renderManifest({ ...input, assetPath: () => undefined });
    expect(md).toContain('No assets included');
  });

  it('describes video assets', () => {
    const input = buildSession();
    const assets: AssetMeta[] = [
      {
        id: 'asset_video_1',
        sessionId: SESSION_ID,
        kind: 'video',
        mime: 'video/webm',
        size: 2048,
      },
    ];
    const md = renderManifest({
      ...input,
      assets,
      assetPath: (id) =>
        id === 'asset_video_1' ? 'video/001-0006.webm' : undefined,
    });
    expect(md).toContain('video/001-0006.webm');
    expect(md).toContain('Video segment (video/webm)');
  });
});
