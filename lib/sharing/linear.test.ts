import { describe, expect, it } from 'vitest';
import { issueBody } from './github';
import { linearIssueLink } from './linear';

describe('Linear handoff', () => {
  it('prefills the title and the published report link exactly', () => {
    const body = issueBody(
      { title: 'Failure & retry', body: '## Evidence\n500 on checkout' },
      'https://abc.reports.pages.dev',
    );
    const link = linearIssueLink('  Failure & retry ', body);
    const url = new URL(link.url);
    expect(url.origin + url.pathname).toBe('https://linear.app/new');
    expect(url.searchParams.get('title')).toBe('Failure & retry');
    expect(url.searchParams.get('description')).toBe(body);
    expect(body).toContain('https://abc.reports.pages.dev');
    expect(link.needsPaste).toBe(false);
  });
  it('drops the description into the clipboard fallback when the URL is too long', () => {
    const link = linearIssueLink('Bug', '錯'.repeat(1500));
    expect(link.needsPaste).toBe(true);
    const url = new URL(link.url);
    expect(url.searchParams.get('title')).toBe('Bug');
    expect(url.searchParams.has('description')).toBe(false);
  });
  it('caps the title at Linear’s 255 characters', () => {
    const link = linearIssueLink('x'.repeat(400), 'body');
    expect(new URL(link.url).searchParams.get('title')).toHaveLength(255);
  });
});
