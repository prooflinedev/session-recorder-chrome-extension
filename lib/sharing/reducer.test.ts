import { describe, expect, it } from 'vitest';
import { initialShareState, shareReducer } from '@/entrypoints/share/reducer';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { defaultSharingSettings } from './settings';
import { appBuildLines, type AppBuildResult } from '@/lib/capture/app-build';
import { formatClock } from '@/lib/export/markdown';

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

  describe('detected app build', () => {
    const result = (
      origin: string,
      values: string[],
      outcome: AppBuildResult['outcome'] = 'single',
    ): AppBuildResult => ({
      origin,
      signal: { source: 'meta', name: 'app-version' },
      outcome,
      values: values.map((value, i) => ({ value, t: i * 1000, url: `${origin}/` })),
    });
    const rows = (appBuild: AppBuildResult[]) =>
      appBuildLines(appBuild, { clock: formatClock, code: (t) => t });
    const prepared = (appBuild: AppBuildResult[]) =>
      shareReducer(initialShareState('L1'), {
        type: 'prepared',
        files: [],
        evidence: '',
        appBuild,
      });

    it('stores the detection result on prepared', () => {
      const found = [result('https://a.example', ['1.0.0'])];
      expect(initialShareState('L1').appBuild).toEqual([]);
      expect(prepared(found).appBuild).toBe(found);
    });
    it('shows plain text for single, changed and multiple', () => {
      expect(rows(prepared([result('https://a.example', ['1.0.0'])]).appBuild)).toEqual([
        '1.0.0 (app-version meta tag)',
      ]);
      const changed = rows([result('https://a.example', ['1.0.0', '1.0.1'], 'changed')]);
      expect(changed).toHaveLength(1);
      expect(changed[0]).toContain('1.0.0');
      expect(changed[0]).toContain('1.0.1');
      const multiple = rows([
        result('https://a.example', ['1.0.0']),
        result('https://b.example', ['2.0.0']),
      ]);
      expect(multiple).toHaveLength(2);
      expect(multiple[0]).toContain('https://a.example');
      expect(multiple[1]).toContain('2.0.0');
      for (const line of [...changed, ...multiple]) expect(line).not.toContain('`');
    });
    it('has nothing to show when no build was detected', () => {
      expect(prepared([]).appBuild).toEqual([]);
    });
  });
});
