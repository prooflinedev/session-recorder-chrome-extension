import { describe, expect, it } from 'vitest';
import { marked } from 'marked';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import type {
  ElementDescriptor,
  EventPayloadMap,
  EventType,
  SessionEvent,
} from '@/lib/session/types';
import { issueBody } from './github';
import { recordedDraft } from './recorded-draft';

function at<T extends EventType>(
  seconds: number,
  type: T,
  payload: EventPayloadMap[T],
): SessionEvent {
  const t = seconds * 1000;
  return {
    id: `e${t}`,
    sessionId: 's',
    t,
    type,
    importance: 0,
    payload,
  } as SessionEvent;
}
function session(initialUrl = 'https://shop.example.com/cart') {
  return new SessionBuilder({ name: 'Checkout total', initialUrl }).build().session;
}
const promo: ElementDescriptor = {
  tag: 'input',
  ariaLabel: 'Discount code',
  text: 'SAVE20',
  selector: '#promo',
};
const apply: ElementDescriptor = { tag: 'button', text: 'Apply', selector: '#apply' };
const click = (seconds: number, descriptor: ElementDescriptor) =>
  at(seconds, 'click', { descriptor, modifiers: [] });
const failed = (seconds: number, url: string, extra: object = {}) =>
  at(seconds, 'net-request', {
    requestId: `r${seconds}`,
    method: 'GET',
    url,
    status: 500,
    requestHeaders: [],
    responseHeaders: [],
    ...extra,
  });
const consoleError = (seconds: number, text: string) =>
  at(seconds, 'console', { level: 'error', text });

describe('recorded issue draft', () => {
  it('leads with reporter comments, then numbered steps and observed errors', () => {
    const draft = recordedDraft(
      session('https://shop.example.com/cart?coupon=X#summary'),
      [
        click(2, promo),
        at(4, 'input', { descriptor: promo, value: 'SAVE', redacted: false }),
        at(5, 'input', { descriptor: promo, value: 'SAVE20', redacted: false }),
        click(6, apply),
        click(7, apply),
        at(8, 'key', { key: 'Enter', modifiers: [], descriptor: promo }),
        at(9, 'spa-route', {
          url: 'https://shop.example.com/checkout/8f14e45fceea167a5a36dedd4bea2543?step=2',
          method: 'pushState',
        }),
        failed(10, 'https://shop.example.com/api/orders/42/promo?debug=1', {
          method: 'POST',
          requestBody: { present: true, text: '{"code":"SAVE20"}' },
        }),
        consoleError(
          11,
          'Promo failed\n    at apply (https://shop.example.com/app.js:10:2)',
        ),
        at(12, 'annotation', {
          shapes: [
            {
              tool: 'text',
              color: '#2f6df0',
              strokeWidth: 2,
              text: 'Total should be $96',
              targetDescriptor: {
                tag: 'div',
                text: 'Total $120.00',
                selector: '#total',
              },
            },
          ],
          viewport: { w: 1280, h: 720 },
        }),
        at(13, 'note', { text: 'Discount shows as\napplied' }),
        // Stored order is not trusted; the recording clock is.
        at(3, 'marker', { name: 'Applying SAVE20' }),
      ],
    );
    expect(draft.title).toBe('Checkout total');
    expect(draft.body).toBe(
      [
        '- `00:03` Applying SAVE20',
        '- `00:12` Total should be $96 (on `Total $120.00`)',
        '- `00:13` Discount shows as applied',
        '',
        '### Steps to reproduce',
        '',
        '1. Open `https://shop.example.com/cart`',
        '2. Type in `Discount code`',
        '3. Click `Apply` (×2)',
        '4. Press `Enter` in `Discount code`',
        '5. Go to `https://shop.example.com/checkout/:id`',
        '',
        '### Observed errors',
        '',
        '- `POST https://shop.example.com/api/orders/:id/promo` returned 500',
        '- Console error: `Promo failed`',
      ].join('\n'),
    );
  });

  it('removes query strings and fragments from pages, requests and messages', () => {
    const { body } = recordedDraft(
      session('https://app.example.com/a?token=secret#top'),
      [
        at(1, 'nav', { url: 'https://app.example.com/b?q=private#part' }),
        at(2, 'tab-switch', {
          toTabId: 2,
          toUrl: 'https://app.example.com/c?session=1',
        }),
        failed(3, 'https://api.example.com/v1/users/7?email=ada%40example.com'),
        at(4, 'error', {
          origin: 'exception',
          message: 'Error loading https://cdn.example.com/x.js?sig=abc#frag',
          stack: 'at load (https://cdn.example.com/x.js?sig=abc:1:1)',
        }),
        consoleError(5, 'GET /api/search?q=private failed'),
      ],
    );
    expect(body).toContain('1. Open `https://app.example.com/a`');
    expect(body).toContain('2. Go to `https://app.example.com/b`');
    expect(body).toContain('3. Switch to `https://app.example.com/c`');
    expect(body).toContain('`GET https://api.example.com/v1/users/:id` returned 500');
    expect(body).toContain(
      'Uncaught exception: `Error loading https://cdn.example.com/x.js`',
    );
    expect(body).toContain('Console error: `GET /api/search failed`');
    expect(body.replace(/^#+ /gm, '')).not.toMatch(
      /[?#]|token|private|session=|email|sig=|frag/,
    );
  });

  it('names fields without the values typed into them', () => {
    // A form control's descriptor text falls back to its current value.
    const name: ElementDescriptor = {
      tag: 'input',
      name: 'username',
      text: 'ada lovelace',
      selector: '#f-user',
    };
    const bare: ElementDescriptor = {
      tag: 'textarea',
      text: 'ada lovelace',
      selector: 'form > textarea',
    };
    const editor: ElementDescriptor = {
      tag: 'div',
      role: 'textbox',
      ariaLabel: 'Bio',
      text: 'ada lovelace',
    };
    const { body } = recordedDraft(session(), [
      click(1, name),
      at(2, 'input', { descriptor: name, value: 'ada lovelace', redacted: false }),
      at(3, 'key', { key: 'Enter', modifiers: [], descriptor: name }),
      at(4, 'input', { descriptor: bare, value: 'ada lovelace', redacted: false }),
      click(5, editor),
      at(6, 'input', {
        descriptor: { ...name, name: 'password' },
        value: '«redacted»',
        redacted: true,
      }),
      at(7, 'input', {
        descriptor: { tag: 'select', name: 'country', text: 'Ada Land' },
        value: 'AL',
        redacted: false,
        inputType: 'select-one',
      }),
      at(8, 'input', {
        descriptor: { tag: 'input', name: 'agree' },
        value: 'on',
        redacted: false,
        inputType: 'checkbox',
      }),
      at(9, 'annotation', {
        shapes: [
          {
            tool: 'text',
            color: '#000',
            strokeWidth: 2,
            text: 'Lost on submit',
            targetDescriptor: name,
          },
        ],
        viewport: { w: 1, h: 1 },
      }),
    ]);
    expect(body).toContain('2. Type in `username`');
    expect(body).toContain('3. Press `Enter` in `username`');
    expect(body).toContain('4. Type in `form > textarea`');
    expect(body).toContain('5. Click `Bio`');
    expect(body).toContain('6. Type in `password`');
    expect(body).toContain('7. Choose an option in `country`');
    expect(body).toContain('Lost on submit (on `username`)');
    expect(body).not.toMatch(/ada|lovelace|redacted|agree/i);
  });

  it('keeps page text from mentioning, referencing or formatting on GitHub', () => {
    const { body } = recordedDraft(session(), [
      click(1, { tag: 'button', text: '@octocat fixes #123 **now** <img src=x>' }),
      click(2, { tag: 'a', text: '`npm test` runs ``twice``' }),
      consoleError(3, 'Ping @team about #42 [link](https://evil.example)'),
    ]);
    const html = marked.parse(body, { async: false }) as string;
    expect(html).toContain(
      '<code>@octocat fixes #123 **now** &lt;img src=x&gt;</code>',
    );
    expect(html).toContain('<code>`npm test` runs ``twice``</code>');
    expect(html).toContain(
      '<code>Ping @team about #42 [link](https://evil.example)</code>',
    );
    const outsideCode = html.replace(/<code>[\s\S]*?<\/code>/g, '');
    expect(outsideCode).not.toMatch(/@|#\d|<img|<strong>|<a /);
  });

  it('caps steps and errors and points to the report for the rest', () => {
    const events = Array.from({ length: 25 }, (_, i) =>
      click(i + 1, { tag: 'button', text: `Item ${i + 1}` }),
    );
    for (let i = 0; i < 5; i++) events.push(consoleError(30 + i, `Failure ${i + 1}`));
    events.push(consoleError(40, 'Failure 1'));
    const { body } = recordedDraft(session(), events);
    expect(body).toContain('20. Click `Item 19`');
    expect(body).not.toContain('21.');
    expect(body).toContain('_6 more in the full report._');
    expect(body).toContain('- Console error: `Failure 1` (×2)');
    expect(body).toContain('- Console error: `Failure 3`');
    expect(body).not.toContain('Failure 4');
    expect(body).toContain('_2 more in the full report._');
  });

  it('leaves out routine noise from the errors', () => {
    const { body } = recordedDraft(session(), [
      failed(1, 'https://www.google-analytics.com/g/collect', {
        status: undefined,
        failed: true,
      }),
      failed(2, 'https://shop.example.com/api/cart', {
        status: undefined,
        failed: true,
        failureReason: 'net::ERR_ABORTED',
      }),
      failed(3, 'https://shop.example.com/api/cart', { status: 404 }),
      at(4, 'error', {
        origin: 'log',
        message:
          'Failed to load resource: the server responded with a status of 404 ()',
      }),
      at(5, 'console', { level: 'warn', text: 'Deprecated API' }),
      at(6, 'net-request', {
        requestId: 'ok',
        method: 'GET',
        url: 'https://shop.example.com/api/ok',
        status: 200,
        requestHeaders: [],
        responseHeaders: [],
      }),
      failed(7, 'https://shop.example.com/api/pay', {
        method: 'POST',
        status: undefined,
        failed: true,
        failureReason: 'net::ERR_CONNECTION_RESET',
      }),
    ]);
    expect(body.split('### Observed errors\n\n')[1]).toBe(
      [
        '- `GET https://shop.example.com/api/cart` returned 404',
        '- `POST https://shop.example.com/api/pay` failed (`net::ERR_CONNECTION_RESET`)',
      ].join('\n'),
    );
  });

  it('drafts an empty recording', () => {
    expect(recordedDraft(session(), []).body).toBe(
      '### Steps to reproduce\n\n1. Open `https://shop.example.com/cart`',
    );
    expect(recordedDraft(session('about:blank'), []).body).toBe(
      'No steps were recorded.',
    );
  });

  it('files with a single recorded-session heading', () => {
    const body = issueBody(
      recordedDraft(session(), [click(1, apply)]),
      'https://abc.reports.pages.dev',
    );
    expect(body.match(/Recorded session/g)).toHaveLength(1);
    expect(body).toContain(
      '2. Click `Apply`\n\n### Recorded session\n[Open the full report]',
    );
  });
});
