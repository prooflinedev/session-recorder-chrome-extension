import { describe, expect, it } from 'vitest';
import { initialShareState, shareReducer } from '@/entrypoints/share/reducer';
import { initialDraft } from './draft';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { defaultSharingSettings } from './settings';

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
  it('uses recorded steps as the draft until a saved summary exists', () => {
    const session = new SessionBuilder().build().session;
    const steps = initialDraft(session.name, '## Steps to reproduce\n\n1. [00:01] Click "Pay"');
    const loaded = shareReducer(initialShareState('L1'), {
      type: 'loaded',
      session,
      settings: defaultSharingSettings(),
      draft: steps,
    });
    expect(loaded.draft).toEqual(steps);
    expect(loaded.draftSource).toBe('initial');
    const saved = shareReducer(initialShareState('L1'), {
      type: 'loaded',
      session,
      settings: defaultSharingSettings(),
      draft: steps,
      saved: { draft: { title: 'Edited', body: 'My summary' }, repository: 'owner/repo' },
    });
    expect(saved.draft.body).toBe('My summary');
  });
  it('keeps the draft source when the expected outcome arrives', () => {
    const session = new SessionBuilder().build().session;
    const loaded = shareReducer(initialShareState('L1'), {
      type: 'loaded',
      session,
      settings: defaultSharingSettings(),
      draft: initialDraft(session.name),
    });
    const next = shareReducer(loaded, {
      type: 'expected',
      session: { ...session, expected: 'The discount should appear on the total.' },
      draft: { title: session.name, body: '## What should have happened\n\nThe discount should appear on the total.' },
    });
    expect(next.session?.expected).toBe('The discount should appear on the total.');
    expect(next.draft.body).toContain('What should have happened');
    expect(next.draftSource).toBe('initial');
  });
  it('prepares new report detail without a review gate', () => {
    const state = shareReducer(initialShareState('L1'), {type: 'prepare', level: 'L2'});
    expect(state.files).toEqual([]);
    expect(state.preparing).toBe(true);
  });
});
