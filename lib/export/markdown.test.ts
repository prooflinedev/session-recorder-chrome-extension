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

import { marked } from 'marked';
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
import type { AppBuildResult } from '@/lib/capture/app-build';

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

  it('renders checkbox and radio changes as CHECK and UNCHECK with the label', () => {
    const input = buildSession();
    const remember = {
      tag: 'input',
      id: 'remember',
      text: 'Remember me',
      selector: '#remember',
    };
    const box = (t: number, checked: boolean): SessionEvent =>
      ev({
        t,
        tabId: 1,
        type: 'input',
        payload: { descriptor: remember, value: 'on', redacted: false, inputType: 'checkbox', checked },
      });
    const events: SessionEvent[] = [
      box(1000, true),
      box(2000, false),
      ev({
        t: 3000,
        tabId: 1,
        type: 'input',
        payload: {
          descriptor: { tag: 'input', id: 'ship-exp', selector: '#ship-exp' },
          value: 'on',
          redacted: false,
          inputType: 'radio',
          checked: true,
        },
      }),
    ];
    const md = renderReport({ ...input, events, assetPath: () => undefined });
    // Ticking then clearing the same box must read differently.
    expect(md).toContain('[00:01] CHECK "Remember me" (#remember, tab 1)');
    expect(md).toContain('[00:02] UNCHECK "Remember me" (#remember, tab 1)');
    // No label: the selector alone identifies the control.
    expect(md).toContain('[00:03] CHECK (#ship-exp, tab 1)');
    expect(md).not.toContain('INPUT "on"');
  });

  it('keeps redacted and pre-existing checkbox events on the INPUT line', () => {
    const input = buildSession();
    const d = { tag: 'input', id: 'show-pw', selector: '#show-pw' };
    const events: SessionEvent[] = [
      // Recorded before checkbox state was captured: no `checked` field.
      ev({ t: 1000, tabId: 1, type: 'input', payload: { descriptor: d, value: 'on', redacted: false, inputType: 'checkbox' } }),
      // A sensitive field never reveals anything beyond the marker.
      ev({ t: 2000, tabId: 1, type: 'input', payload: { descriptor: d, value: '«redacted»', redacted: true, inputType: 'checkbox', checked: true } }),
    ];
    const md = renderReport({ ...input, events, assetPath: () => undefined });
    expect(md).toContain('[00:01] INPUT "on" into (#show-pw, tab 1)');
    expect(md).toContain('[00:02] INPUT "«redacted»" into (#show-pw, tab 1)');
    expect(md).not.toContain('CHECK');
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

describe('code fences around captured text', () => {
  // Captured text is page-controlled. Markdown it carries must stay inside its
  // code block, so render the report as a reader would and check what escaped.
  const INJECTED = 'INJECTED_MARKUP';
  const hostile = [
    'assistant reply:',
    '```',
    `## ${INJECTED} heading`,
    `![${INJECTED}](https://tracker.example/pixel.png) cc @octocat`,
    '```js',
    'left open',
  ].join('\n');

  function render(extra: SessionEvent[]): { md: string; outside: string } {
    const input = buildSession();
    const md = renderReport({
      ...input,
      events: [...input.events, ...extra],
    });
    const html = marked.parse(md, { async: false, gfm: true }) as string;
    // Everything a reader sees as markup rather than as code.
    const outside = html.replace(/<pre>[\s\S]*?<\/pre>/g, '');
    return { md, outside };
  }

  it('keeps fence lines in console text inside the console block', () => {
    const { md, outside } = render([
      ev({
        t: 4500,
        tabId: 1,
        type: 'console',
        payload: { level: 'log', text: hostile },
      }),
    ]);
    expect(outside).not.toContain(INJECTED);
    expect(outside).not.toContain('tracker.example');
    expect(md).toContain(`\`\`\`\`\n${hostile}\n\`\`\`\`\n`);
  });

  it('keeps fence lines in an error stack inside the stack block', () => {
    const { outside } = render([
      ev({
        t: 4500,
        tabId: 1,
        type: 'error',
        payload: {
          message: 'boom',
          origin: 'exception',
          stack: `Error: boom\n\`\`\`\n**${INJECTED}**\n    at run (app.js:1:1)`,
        },
      }),
    ]);
    expect(outside).not.toContain(INJECTED);
  });

  it('closes an indented fence line in a body only with a longer fence', () => {
    const text = `{"md":"x"}\n   \`\`\`\`\n# ${INJECTED}`;
    const { md, outside } = render([
      ev({
        t: 4500,
        tabId: 1,
        type: 'net-request',
        payload: {
          requestId: 'req-fence',
          method: 'GET',
          url: 'https://api.example.com/v1/chat',
          status: 200,
          requestHeaders: [],
          responseHeaders: [],
          responseBody: { present: true, mime: 'application/json', text },
        },
      }),
    ]);
    expect(outside).not.toContain(INJECTED);
    // One backtick longer than the longest run, keeping the language tag.
    expect(md).toContain(`\`\`\`\`\`json\n${text}\n\`\`\`\`\`\n`);
  });

  it('renders the next event after text that ends in a fence line', () => {
    // With a fixed fence, the text's own ``` closes the block and the
    // renderer's closing ``` opens a new one that swallows the next event.
    const { outside } = render([
      ev({
        t: 4500,
        tabId: 1,
        type: 'console',
        payload: { level: 'log', text: 'start\n```' },
      }),
      ev({
        t: 4600,
        tabId: 1,
        type: 'error',
        payload: { message: 'later failure', origin: 'exception' },
      }),
    ]);
    // The timeline's ERROR line, not its copy in the console appendix.
    expect(outside).toContain('</strong> (exception) later failure');
  });

  it('keeps the three-backtick fence for text without backticks', () => {
    const { md } = render([
      ev({
        t: 4500,
        tabId: 1,
        type: 'console',
        payload: { level: 'log', text: 'plain message' },
      }),
    ]);
    expect(md).toContain('console.log\n```\nplain message\n```\n');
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

describe('renderReport app build', () => {
  const header = { source: 'header', name: 'x-commit-sha' } as const;
  const result = (
    outcome: AppBuildResult['outcome'],
    values: [string, number][],
    origin = 'https://app.example.com',
    signal: AppBuildResult['signal'] = header,
  ): AppBuildResult => ({
    origin,
    signal,
    outcome,
    values: values.map(([value, t]) => ({ value, t, url: `${origin}/x` })),
  });
  const render = (appBuild?: AppBuildResult[]) =>
    renderReport({ ...buildSession(), ...(appBuild ? { appBuild } : {}) });

  it('renders no line unless a caller passes appBuild', () => {
    expect(render()).not.toContain('App build');
  });

  it('renders a single value with its source', () => {
    const md = render([result('single', [['a1b2c3d', 0]])]);
    expect(md).toContain('- **App build:** `a1b2c3d` (`x-commit-sha` response header)');
    const meta = render([
      result('single', [['1.4.2', 0]], undefined, { source: 'meta', name: 'version' }),
    ]);
    expect(meta).toContain('- **App build:** `1.4.2` (`version` meta tag)');
  });

  it('renders a change as first seen at, not deployed at', () => {
    const md = render([result('changed', [['aaa', 500], ['bbb', 2250]])]);
    expect(md).toContain('changed during the recording');
    expect(md).toContain('`aaa` first seen at 00:00, `bbb` first seen at 00:02');
    expect(md).not.toMatch(/deployed/i);
  });

  it('puts a timeline line at each first-seen time, in order', () => {
    const md = render([result('changed', [['aaa', 500], ['bbb', 2250]])]);
    const at = (s: string) => md.indexOf(s);
    const first = at('[00:00] App build `aaa` first seen');
    const second = at('[00:02] App build `bbb` first seen');
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    // 2250ms falls after the click at 2000 and before the input at 2500.
    expect(at('CLICK "Submit order"')).toBeLessThan(second);
    expect(second).toBeLessThan(at('INPUT "SAVE10"'));
  });

  it('describes several builds as serving the app, with no timeline line', () => {
    const md = render([result('multiple', [['aaa', 100], ['bbb', 200]])]);
    expect(md).toContain('several builds serving the app: `aaa`, `bbb`');
    expect(md).not.toMatch(/first seen/);
  });

  it('says "not detected" without listing names tried', () => {
    const md = render([]);
    expect(md).toContain('- **App build:** not detected');
    expect(md).not.toContain('x-commit-sha');
  });

  it('adds one sub-line per origin', () => {
    const md = render([
      result('single', [['a', 0]]),
      result('single', [['b', 0]], 'https://other.example.com'),
    ]);
    expect(md).toContain('- **App build:**\n  - `https://app.example.com`: `a`');
    expect(md).toContain('  - `https://other.example.com`: `b`');
  });

  it('neutralizes page-supplied values', () => {
    const md = render([result('single', [['x`\n@evil\u0007 # h', 0]])]);
    const line = md.split('\n').find((l) => l.startsWith('- **App build:**'))!;
    expect(line).toBe('- **App build:** `x @evil # h` (`x-commit-sha` response header)');
  });

  it('renders raw app-build events as nothing', () => {
    const input = buildSession();
    const events = [
      ...input.events,
      ev({
        t: 4000,
        tabId: 1,
        type: 'app-build',
        payload: { source: 'meta', name: 'version', value: '9.9.9', url: 'https://app.example.com/' },
      }),
    ];
    const md = renderReport({ ...input, events });
    expect(md).not.toContain('9.9.9');
    expect(md).not.toContain('App build');
  });
});
