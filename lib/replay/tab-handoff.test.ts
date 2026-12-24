import { describe, expect, it, vi } from 'vitest';
import { TabHandoff } from './tab-handoff';

describe('following a linked tab', () => {
  it('only offers tabs opened by the captured tab and keeps capturing if declined', () => {
    const acquire = vi.fn();
    const handoff = new TabHandoff(1, acquire);
    handoff.tabOpened({ id: 2, openerTabId: 9 });
    expect(handoff.pendingTabId).toBeUndefined();
    handoff.tabOpened({ id: 3, openerTabId: 1 });
    expect(handoff.pendingTabId).toBe(3);
    handoff.decline();
    expect(handoff.activeTabId).toBe(1);
    expect(handoff.pendingTabId).toBeUndefined();
    expect(acquire).not.toHaveBeenCalled();
  });

  it('switches only after the linked stream becomes ready', async () => {
    let ready!: () => void;
    const handoff = new TabHandoff(1, () => new Promise<void>(resolve => { ready = resolve; }));
    handoff.tabOpened({ id: 2, openerTabId: 1 });
    const switching = handoff.accept();
    expect(handoff.activeTabId).toBe(1);
    ready();
    await switching;
    expect(handoff.activeTabId).toBe(2);
  });

  it('retains the original tab when Chrome refuses the new stream', async () => {
    const handoff = new TabHandoff(1, async () => { throw new Error('Capture denied'); });
    handoff.tabOpened({ id: 2, openerTabId: 1 });
    await expect(handoff.accept()).rejects.toThrow('Capture denied');
    expect(handoff.activeTabId).toBe(1);
  });
});

describe('following linked tabs automatically', () => {
  it('switches to a linked tab as soon as the user views it, without asking', async () => {
    const acquire = vi.fn(async () => {});
    const handoff = new TabHandoff(1, acquire);
    handoff.tabOpened({ id: 2, openerTabId: 1 });
    await handoff.tabActivated(2);
    expect(acquire).toHaveBeenCalledWith(2);
    expect(handoff.activeTabId).toBe(2);
    expect(handoff.pendingTabId).toBeUndefined();
  });

  it('follows the user back to the first tab', async () => {
    const acquire = vi.fn(async () => {});
    const handoff = new TabHandoff(1, acquire);
    handoff.tabOpened({ id: 2, openerTabId: 1 });
    await handoff.tabActivated(2);
    await handoff.tabActivated(1);
    expect(handoff.activeTabId).toBe(1);
  });

  it('follows tabs opened from a linked tab', async () => {
    const handoff = new TabHandoff(1, async () => {});
    handoff.tabOpened({ id: 2, openerTabId: 1 });
    await handoff.tabActivated(2);
    handoff.tabOpened({ id: 3, openerTabId: 2 });
    await handoff.tabActivated(3);
    expect(handoff.activeTabId).toBe(3);
  });

  it('never follows a tab that is not linked', async () => {
    const acquire = vi.fn(async () => {});
    const handoff = new TabHandoff(1, acquire);
    handoff.tabOpened({ id: 9 });
    handoff.tabOpened({ id: 8, openerTabId: 7 });
    await handoff.tabActivated(9);
    await handoff.tabActivated(8);
    expect(acquire).not.toHaveBeenCalled();
    expect(handoff.activeTabId).toBe(1);
  });

  it('ignores viewing the tab that is already recorded', async () => {
    const acquire = vi.fn(async () => {});
    const handoff = new TabHandoff(1, acquire);
    await handoff.tabActivated(1);
    expect(acquire).not.toHaveBeenCalled();
  });

  it('stays on the current tab when Chrome refuses the linked tab', async () => {
    const handoff = new TabHandoff(1, async () => { throw new Error('Open a website in the linked tab first.'); });
    handoff.tabOpened({ id: 2, openerTabId: 1 });
    await expect(handoff.tabActivated(2)).rejects.toThrow();
    expect(handoff.activeTabId).toBe(1);
  });

  it('forgets closed tabs', async () => {
    const acquire = vi.fn(async () => {});
    const handoff = new TabHandoff(1, acquire);
    handoff.tabOpened({ id: 2, openerTabId: 1 });
    handoff.tabClosed(2);
    await handoff.tabActivated(2);
    expect(acquire).not.toHaveBeenCalled();
  });

  it('runs one switch at a time and ends on the tab viewed last', async () => {
    const order: number[] = [];
    let release!: () => void;
    const handoff = new TabHandoff(1, async (tab) => {
      order.push(tab);
      if (tab === 2) await new Promise<void>((r) => { release = r; });
    });
    handoff.tabOpened({ id: 2, openerTabId: 1 });
    handoff.tabOpened({ id: 3, openerTabId: 1 });
    const first = handoff.tabActivated(2);
    const second = handoff.tabActivated(3);
    await Promise.resolve();
    expect(order).toEqual([2]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual([2, 3]);
    expect(handoff.activeTabId).toBe(3);
  });

  it('keeps replay going when the followed linked tab closes: the tab it came from is followed again', async () => {
    const acquired: number[] = [];
    const handoff = new TabHandoff(1, async (tab) => void acquired.push(tab));
    handoff.tabOpened({ id: 2, openerTabId: 1 });
    await handoff.tabActivated(2);
    expect(handoff.tabClosed(2), 'Replay can continue on tab 1').toBe(true);
    await handoff.tabActivated(1);
    expect(acquired).toEqual([2, 1]);
    expect(handoff.activeTabId).toBe(1);
  });

  it('reports that replay cannot continue when the last linked tab closes', async () => {
    const handoff = new TabHandoff(1, async () => {});
    handoff.tabOpened({ id: 2, openerTabId: 1 });
    expect(handoff.tabClosed(2), 'A closed tab that is not recorded changes nothing').toBe(true);
    expect(handoff.tabClosed(1)).toBe(false);
  });

  it('stops when the last background tab closes while waiting for a linked tab', async () => {
    const handoff = new TabHandoff(1, async () => {});
    handoff.tabOpened({ id: 2, openerTabId: 1 });
    await handoff.tabActivated(2);
    expect(handoff.tabClosed(2)).toBe(true);
    expect(handoff.tabClosed(1)).toBe(false);
  });

  it('cancels queued switches and waits for in-progress cleanup on stop', async () => {
    let release!: () => void;
    const acquire = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const handoff = new TabHandoff(1, acquire);
    handoff.tabOpened({ id: 2, openerTabId: 1 });
    handoff.tabOpened({ id: 3, openerTabId: 1 });
    const first = handoff.tabActivated(2);
    const second = handoff.tabActivated(3);
    const stopped = handoff.dispose();
    release();
    await Promise.all([first, second, stopped]);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(handoff.pendingTabId).toBeUndefined();
  });
});
