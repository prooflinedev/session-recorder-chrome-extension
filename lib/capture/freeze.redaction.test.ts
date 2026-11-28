import { describe, expect, it } from 'vitest';
import type { FreezePayload, RedactionRules } from '@/lib/session/types';
import { redactFreeze } from './freeze';
import { redactUrl, redactUrlsInText } from './redaction';

const RULES: RedactionRules = { headerNames: [], bodyKeyPatterns: [], urlParamPatterns: [] };

const redactors = {
  url: (u: string) => redactUrl(u, RULES),
  text: (t: string) => redactUrlsInText(t, RULES),
};

describe('redactFreeze', () => {
  it('masks script URLs', () => {
    const p: FreezePayload = {
      cause: 'page',
      durationMs: 900,
      scripts: [{ url: 'https://cdn.example.com/app.js?token=abc123', fn: 'busyWork', durationMs: 900 }],
    };
    const out = redactFreeze(p, redactors);
    expect(JSON.stringify(out)).not.toContain('abc123');
    expect(out.scripts[0]!.fn).toBe('busyWork');
  });

  it('masks a URL invoker and leaves a non-URL invoker alone', () => {
    const p: FreezePayload = {
      cause: 'page',
      durationMs: 900,
      scripts: [
        { invoker: 'https://cdn.example.com/app.js?token=abc123', durationMs: 900 },
        { invoker: 'BUTTON#pay.onclick', durationMs: 5 },
      ],
    };
    const out = redactFreeze(p, redactors);
    expect(JSON.stringify(out)).not.toContain('abc123');
    expect(out.scripts[1]!.invoker).toBe('BUTTON#pay.onclick');
  });
});
