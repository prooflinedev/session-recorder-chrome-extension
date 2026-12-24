import { describe, expect, it } from 'vitest';
import { ReplayTabHistory } from './tab-history';

const first = 'https://example.test/start';
const next = 'https://example.test/next?token=«redacted»';
const linked = 'https://linked.test/';

describe('ReplayTabHistory', () => {
  it('bounds tab metadata even when a single-page app updates long URLs continuously', () => {
    const history = new ReplayTabHistory();
    const long = 'x'.repeat(20_000);
    for (let i = 0; i < 600; i++) history.visit(i, first + '/' + i + '?' + long, i);
    const tabs = history.snapshot(0, 600);
    expect(tabs.length).toBeLessThanOrEqual(512);
    expect(tabs.at(-1)?.url).toContain('/599?');
    expect(tabs.every(tab => tab.url.length <= 4096)).toBe(true);
  });

  it('keeps the starting URL separately from the current URL after same-tab navigation', () => {
    const history = new ReplayTabHistory();
    history.visit(1, first, 0);
    history.visit(1, first, 200);
    history.visit(1, next, 500);
    const final = 'https://example.test/final';
    history.visit(1, final, 800);
    expect(history.snapshot(0, 650)[0]?.url).toBe(next);
    expect(history.snapshot(0, 900)).toEqual([
      { tabId: 1, url: final, title: '', attachedAt: 0, detachedAt: 900, attached: false, role: 'primary' },
    ]);
    expect(history.initialUrl(0)).toBe(first);
    expect(history.snapshot(500, 120_500)).toEqual([
      { tabId: 1, url: final, title: '', attachedAt: 500, detachedAt: 120_500, attached: false, role: 'primary' },
    ]);
    expect(history.initialUrl(500)).toBe(next);
  });

  it('drops expired visits and clips retained tab bounds to two minutes even before a heartbeat', () => {
    const history = new ReplayTabHistory();
    history.visit(1, first, 0);
    history.visit(2, linked, 100);
    history.visit(1, next, 1_000);
    expect(history.snapshot(0, 120_500)).toEqual([
      { tabId: 2, url: linked, title: '', attachedAt: 500, detachedAt: 1_000, attached: false, role: 'primary' },
      { tabId: 1, url: next, title: '', attachedAt: 1_000, detachedAt: 120_500, attached: false, role: 'adopted' },
    ]);
    expect(history.initialUrl(500)).toBe(linked);
  });

  it('respects close times and gaps, ignoring late close events for a different tab', () => {
    const history = new ReplayTabHistory();
    history.visit(1, first, 0);
    history.visit(2, linked, 100);
    history.close(1, 200);
    history.close(2, 300);
    history.close(2, 400);
    history.visit(1, next, 500);
    expect(history.snapshot(50, 550).map(({ tabId, attachedAt, detachedAt }) => [tabId, attachedAt, detachedAt]))
      .toEqual([[1, 50, 100], [2, 100, 300], [1, 500, 550]]);
    expect(history.snapshot(300, 450)).toEqual([]);
    expect(history.initialUrl(300)).toBe(next);
  });

  it('forgets closed tabs on prune and retains the page still in view', () => {
    const history = new ReplayTabHistory();
    history.visit(1, first, 0);
    history.visit(2, linked, 100);
    history.prune(100);
    expect(history.snapshot(0, 250).map(tab => tab.url)).toEqual([linked]);
    history.close(2, 300);
    history.prune(300);
    expect(history.snapshot(0, 400)).toEqual([]);
  });

  it('keeps snapshots independent and clears unsaved history when stopped', () => {
    const history = new ReplayTabHistory();
    history.visit(1, first, 10);
    const saved = history.snapshot(0, 20);
    saved[0]!.url = 'changed';
    expect(history.snapshot(0, 30)[0]).toMatchObject({ url: first, detachedAt: 30 });
    history.clear();
    expect(history.snapshot(0, 40)).toEqual([]);
    expect(history.initialUrl(0)).toBe('');
    expect(saved[0]!.detachedAt).toBe(20);
  });
});
