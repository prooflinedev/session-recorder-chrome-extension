import { describe, expect, it } from 'vitest';
import { githubIssueLink, issueBody, repositoryPath, withBuildLine } from './github';
import { appBuildIssueLine, type AppBuildResult } from '@/lib/capture/app-build';
import { formatClock } from '@/lib/export/markdown';
import { cloudflareTokenUrl } from './settings';

describe('issue handoff', () => {
  it('includes a protected report link and encodes Markdown exactly', () => {
    const body = issueBody(
      { title: 'Failure & retry', body: '## Evidence\n500 on checkout' },
      'https://abc.reports.pages.dev',
    );
    const link = githubIssueLink(
      'https://github.com/owner/repo',
      'Failure & retry',
      body,
    );
    expect(new URL(link.url).searchParams.get('body')).toBe(body);
    expect(body).toContain('Cloudflare Access sign-in required');
    expect(link.needsPaste).toBe(false);
  });
  it('uses the clipboard fallback for long and multibyte summaries', () => {
    const link = githubIssueLink('owner/repo', 'Bug', '錯'.repeat(1500));
    expect(link.needsPaste).toBe(true);
    expect(new URL(link.url).searchParams.has('body')).toBe(false);
  });
  it.each([
    'https://evil.example/o/r',
    'owner/repo/issues',
    'owner/..',
    'owner/repo?x=y',
  ])('rejects an invalid destination %s', (value) => {
    expect(() => repositoryPath(value)).toThrow();
  });
  it('preconfigures only Pages Edit and Access Read for the requested account', () => {
    const account = 'a'.repeat(32);
    const url = new URL(cloudflareTokenUrl(account));
    expect(url.searchParams.get('accountId')).toBe(account);
    expect(JSON.parse(url.searchParams.get('permissionGroupKeys')!)).toEqual([
      { key: 'page', type: 'edit' },
      { key: 'access', type: 'read' },
    ]);
  });

  describe('build line', () => {
    const URL_ = 'https://abc.reports.pages.dev';
    const draft = { title: 'T', body: 'Body' };
    const built = (value: string, outcome: AppBuildResult['outcome'] = 'single'): AppBuildResult[] => [
      {
        origin: 'https://app.example.com',
        signal: { source: 'header', name: 'x-commit-sha' },
        outcome,
        values: [{ value, t: 0, url: 'https://app.example.com/' }],
      },
    ];
    it('adds the line to the Recorded session section only when a build was detected', () => {
      const line = appBuildIssueLine(built('a1b2c3d'), formatClock);
      expect(line).toBe('**App build:** `a1b2c3d` (`x-commit-sha` response header)');
      const body = issueBody(draft, URL_, line);
      expect(body).toContain(`### Recorded session\n${line}\n\n[Open the full report]`);
      expect(issueBody(draft, URL_)).not.toContain('App build');
      expect(appBuildIssueLine([], formatClock)).toBeUndefined();
    });
    it('neutralizes backticks, mentions, newlines and control characters', () => {
      const line = appBuildIssueLine(
        built('v1`\n@everyone [x](https://evil.example)\n# heading\u0000\u001b[31m'),
        formatClock,
      )!;
      expect(line.split('\n')).toHaveLength(1);
      // eslint-disable-next-line no-control-regex
      expect(line).not.toMatch(/[\u0000-\u001f]/);
      // The value is one code span: exactly the span's own two backticks plus the signal's two.
      expect(line.match(/`/g)).toHaveLength(4);
      expect(line).toContain('`v1 @everyone [x](https://evil.example) # heading [31m`');
    });
    it('puts several origins on bullet lines', () => {
      const two = [...built('a'), { ...built('b')[0]!, origin: 'https://other.example.com' }];
      expect(appBuildIssueLine(two, formatClock)).toBe(
        '**App build:**\n- `https://app.example.com`: `a` (`x-commit-sha` response header)\n- `https://other.example.com`: `b` (`x-commit-sha` response header)',
      );
    });
    it('appends to a managed body at send time without touching the draft', () => {
      const d = { title: 'T', body: 'Body' };
      expect(withBuildLine(d.body, '**App build:** x')).toBe('Body\n\n**App build:** x\n');
      expect(withBuildLine(d.body)).toBe('Body');
      expect(d.body).toBe('Body');
    });
  });
});
