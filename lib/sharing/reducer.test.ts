import { describe, expect, it } from 'vitest';
import { initialShareState, shareReducer } from '@/entrypoints/share/reducer';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { defaultSharingSettings } from './settings';
import { withContractResult } from './draft';
import { marked } from 'marked';

describe('share workflow state', () => {
  it('preserves a recoverable deployment and edited draft after an operation fails', () => {
    const publication = {
      level: 'L1' as const,
      destination: {
        accountId: 'a',
        projectName: 'p',
        accessAppId: 'id',
        teamDomain: 'team',
      },
      deployment: {
        id: '1',
        environment: 'preview',
        url: 'https://abc.reports.pages.dev',
      },
    };
    let state = shareReducer(initialShareState('L1'), {
      type: 'loaded',
      session: new SessionBuilder().build().session,
      settings: defaultSharingSettings(),
      saved: {
        draft: { title: 'Edited', body: 'My summary' },
        repository: 'owner/repo',
        publication,
      },
    });
    state = shareReducer(state, { type: 'start', operation: 'check' });
    state = shareReducer(state, { type: 'error', message: 'Timeout' });
    state = shareReducer(state, { type: 'finish' });
    expect(state.publication).toEqual(publication);
    expect(state.draft.title).toBe('Edited');
    expect(state.operation).toBe('idle');
  });
  it('prepares new report detail without a review gate', () => {
    const state = shareReducer(initialShareState('L1'), {type: 'prepare', level: 'L2'});
    expect(state.files).toEqual([]);
    expect(state.preparing).toBe(true);
  });

  it('clears a stale result when the saved draft has no result', () => {
    const state = { ...initialShareState('L1'), contractResult: 'old result' };
    const updated = shareReducer(state, { type: 'saved', saved: {
      draft: { title: 'Title', body: 'Body' }, repository: 'owner/repo',
    } });
    expect(updated.contractResult).toBeUndefined();
  });
  it('indents all lines after CR, CRLF and LF in attached evidence', () => {
    const draft = withContractResult({ title: 't', body: 'body' }, 'a\rb\r\nc\nd');
    expect(draft.body).toContain('    a\n    b\n    c\n    d');
  });
  it('separates evidence from indented code in the draft', () => {
    const draft = withContractResult({ title: 't', body: '    original code' }, 'actual evidence');
    expect(marked.parse(draft.body, { async: false })).toMatch(/actual evidence\n<\/code><\/pre>[\s\S]*<pre><code>original code/);
  });
  it('keeps the evidence heading outside an unclosed draft code fence', () => {
    const draft = withContractResult({ title: 't', body: '```js\nunfinished' }, '/orderId: invalid');
    const html = marked.parse(draft.body, { async: false });
    expect(html).toContain('<pre><code>/orderId: invalid');
    expect(html).toContain('<h3>API contract check</h3>');
    expect(html.indexOf('<h3>')).toBeLessThan(html.indexOf('<pre><code class="language-js">'));
  });
});
