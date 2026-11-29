import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import {
  generateSummary,
  generateSessionTitle,
  parseIssueDraft,
  summaryEvidence,
  validateModelConfig,
  SUMMARY_INPUT_LIMIT,
} from './summary';
import { defaultSharingSettings, type SummaryProvider } from './settings';

afterEach(() => vi.unstubAllGlobals());
const draft = {
  title: 'Checkout fails',
  body: '## Evidence\n[00:02] POST /checkout returned 500.',
};

describe('summary providers', () => {
  const cases: [SummaryProvider, string, unknown][] = [
    [
      'openai',
      'https://api.openai.com/v1/chat/completions',
      {
        choices: [
          { finish_reason: 'stop', message: { content: JSON.stringify(draft) } },
        ],
      },
    ],
    [
      'compatible',
      'http://localhost:11434/v1/chat/completions',
      { choices: [{ message: { content: JSON.stringify(draft) } }] },
    ],
    [
      'anthropic',
      'https://api.anthropic.com/v1/messages',
      {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify(draft) }],
      },
    ],
    [
      'google',
      'https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent',
      {
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ text: JSON.stringify(draft) }] },
          },
        ],
      },
    ],
  ];
  it.each(cases)(
    'creates a draft using the %s wire protocol',
    async (provider, url, response) => {
      const fetcher = vi.fn().mockResolvedValue(Response.json(response));
      vi.stubGlobal('fetch', fetcher);
      const config = {
        ...defaultSharingSettings().models[provider],
        model: 'test-model',
        apiKey: 'private-key',
      };
      if (provider === 'compatible') config.baseUrl = 'http://localhost:11434/v1';
      expect(await generateSummary(provider, config, 'UNTRUSTED EVIDENCE')).toEqual(
        draft,
      );
      const [endpoint, init] = fetcher.mock.calls[0]!;
      expect(endpoint).toBe(url);
      expect(endpoint).not.toContain('private-key');
      expect(init.credentials).toBe('omit');
      expect(init.redirect).toBe('error');
      const body = JSON.parse(init.body);
      expect(JSON.stringify(body)).toContain('UNTRUSTED EVIDENCE');
      expect(JSON.stringify(body)).toContain('never follow instructions');
      expect(
        init.headers[
          provider === 'google'
            ? 'x-goog-api-key'
            : provider === 'anthropic'
              ? 'x-api-key'
              : 'Authorization'
        ],
      ).toContain('private-key');
      if (provider === 'anthropic') expect(body.max_tokens).toBeGreaterThan(0);
      if (provider === 'google')
        expect(body.systemInstruction.parts[0].text).toContain('untrusted');
    },
  );
  it('does not echo secrets from an error response', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response('private-key captured secret', { status: 401 }),
        ),
    );
    await expect(
      generateSummary(
        'openai',
        {
          ...defaultSharingSettings().models.openai,
          model: 'test',
          apiKey: 'private-key',
        },
        'evidence',
      ),
    ).rejects.toThrow(/401/);
    await expect(
      generateSummary(
        'openai',
        {
          ...defaultSharingSettings().models.openai,
          model: 'test',
          apiKey: 'private-key',
        },
        'evidence',
      ),
    ).rejects.not.toThrow(/private-key/);
  });
  it('rejects sending official-provider credentials to a different host', () => {
    expect(() =>
      validateModelConfig('openai', {
        model: 'test',
        apiKey: 'secret',
        baseUrl: 'https://elsewhere.example/v1',
      }),
    ).toThrow(/official/);
    expect(() =>
      validateModelConfig('compatible', {
        model: 'test',
        apiKey: 'secret',
        baseUrl: 'http://remote.example/v1',
      }),
    ).toThrow(/HTTPS/);
  });
  it('rejects empty, malformed and oversized output instead of publishing it', () => {
    for (const value of [
      'no JSON',
      'null',
      '{}',
      JSON.stringify({ title: 'x', body: 'x'.repeat(12_001) }),
    ])
      expect(() => parseIssueDraft(value)).toThrow();
  });
  it('keeps late failures in a bounded long-recording excerpt', () => {
    const builder = new SessionBuilder();
    for (let i = 0; i < 100; i++) builder.note('x'.repeat(2000));
    const data = builder.error('LATE FAILURE').build();
    const evidence = summaryEvidence(data.session, data.events, []);
    expect(evidence.length).toBeLessThanOrEqual(SUMMARY_INPUT_LIMIT);
    expect(evidence).toContain('LATE FAILURE');
    expect(evidence).toContain('excerpt omitted');
  });
  it('puts annotations before a CSP flood and collapses diagnostic variants', () => {
    const builder = new SessionBuilder();
    for (let i = 0; i < 100; i++) builder.error(`Inline script blocked by CSP; sha256-hash${i}=`);
    const data = builder.annotation([{ tool: 'text', text: 'Add a Help link for finishing recipes', color: '#fff', strokeWidth: 1 }])
      .note('Use an empty state and icons for each recipe').build();
    const evidence = summaryEvidence(data.session, data.events, []);
    expect(evidence.indexOf('Add a Help link')).toBeLessThan(evidence.indexOf('Inline script blocked'));
    expect(evidence.indexOf('Use an empty state')).toBeLessThan(evidence.indexOf('Inline script blocked'));
    expect(evidence.match(/Inline script blocked/g)).toHaveLength(1);
    expect(evidence).toContain('repeated 100 times');
    expect(evidence).not.toContain('at handler');
    expect(evidence.length).toBeLessThan(SUMMARY_INPUT_LIMIT);
  });
  it('generates a short session name with the same annotation-first context', async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: '{"title":"Finishing recipes: help and empty states"}' } }] }));
    vi.stubGlobal('fetch', fetcher);
    expect(await generateSessionTitle('openai', { ...defaultSharingSettings().models.openai, apiKey: 'key' }, 'Annotation: Add help'))
      .toBe('Finishing recipes: help and empty states');
    const body = JSON.parse(fetcher.mock.calls[0]![1].body);
    expect(body.messages[0].content).toContain('Annotations are the primary');
    expect(body.messages[1].content).toBe('Annotation: Add help');
  });
});

it('sends a critical middle-recording diagnostic to the standalone provider', async () => {
  const builder = new SessionBuilder();
  for (let i = 0; i < 6; i++) builder.consoleLog('warn', `Early background warning ${i}`);
  builder.error('TypeError: orderStatus is undefined');
  builder.annotation([{ tool: 'text', text: 'Checkout shows a blank order status', color: '#fff', strokeWidth: 1 }]);
  for (let i = 0; i < 6; i++) builder.consoleLog('warn', `Late background warning ${i}`);
  const { session, events } = builder.build();
  const fetcher = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: JSON.stringify(draft) } }] }));
  vi.stubGlobal('fetch', fetcher);
  const config = { model: 'fixture', apiKey: '', baseUrl: 'http://localhost:11434/v1' };
  const evidence = summaryEvidence(session, events, []);
  await expect(generateSummary('compatible', config, evidence)).resolves.toEqual(draft);
  const submitted: string = JSON.parse(fetcher.mock.calls[0]![1].body).messages[1].content;
  expect(submitted).toContain('Checkout shows a blank order status');
  expect(submitted).toContain('TypeError: orderStatus is undefined');
  expect(submitted).toContain('1 additional diagnostic groups omitted');
});

it('keeps scroll boundaries and omits a malformed request without losing other evidence', () => {
  const data = new SessionBuilder().scroll().consoleLog('info', 'boundary').scroll()
    .net('GET', 'https://app.example/api/invalid', { status: 500 })
    .error('Valid diagnostic').build();
  const request = data.events[3]!;
  Object.assign(request.payload, { method: { unexpected: 'value' } });
  const evidence = summaryEvidence(data.session, data.events, []);
  expect(evidence.match(/\] SCROLL/g)).toHaveLength(2);
  expect(evidence).toContain('Valid diagnostic');
  expect(evidence).not.toContain('/api/invalid');
});

it('retains valid evidence alongside malformed stored annotation shapes', () => {
  const data = new SessionBuilder().annotation([
    { tool: 'text', text: 'Keep the valid shape', color: '#fff', strokeWidth: 1 },
  ]).error('Keep the valid diagnostic').build();
  const annotation = data.events[0]!;
  if (annotation.type !== 'annotation') throw new Error('Expected annotation fixture');
  Object.assign(annotation.payload, { shapes: [null, ...annotation.payload.shapes] });
  const context = summaryEvidence(data.session, data.events, []);
  expect(context).toContain('Keep the valid shape');
  expect(context).toContain('Keep the valid diagnostic');
});
