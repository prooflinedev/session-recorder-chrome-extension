// Tracks the recorded tab's linked tabs: tabs opened from it, and tabs opened
// from those. Replay follows the user automatically between linked tabs and
// never follows a tab that is not linked.
export class TabHandoff {
  pendingTabId?: number;
  private linked = new Set<number>();
  private queue: Promise<void> = Promise.resolve();
  private running = 0;

  constructor(public activeTabId: number, private acquire: (tab: number) => Promise<void>) {
    this.linked.add(activeTabId);
  }

  tabOpened(tab: { id?: number; openerTabId?: number }): void {
    if (tab.id === undefined || tab.openerTabId === undefined || !this.linked.has(tab.openerTabId)) return;
    this.linked.add(tab.id);
    if (tab.openerTabId === this.activeTabId) this.pendingTabId = tab.id;
  }

  /**
   * Returns whether replay can go on. When the recorded tab itself closes,
   * replay waits for the user to return to another linked tab.
   */
  tabClosed(tabId: number): boolean {
    this.linked.delete(tabId);
    if (this.pendingTabId === tabId) this.pendingTabId = undefined;
    return this.linked.size > 0;
  }

  /** Cancel queued switches and let an attachment already in progress clean up. */
  dispose(): Promise<void> {
    this.linked.clear();
    this.pendingTabId = undefined;
    return this.queue;
  }

  decline(): void { this.pendingTabId = undefined; }

  /** The user is now viewing this tab: follow it if it is linked. Switches run one at a time. */
  tabActivated(tabId: number): Promise<void> {
    // Start at once when idle, so Chrome sees the switch in the same task.
    const run = (this.running ? this.queue.then(() => this.switchTo(tabId)) : this.switchTo(tabId)).finally(() => {
      this.running--;
    });
    this.running++;
    this.queue = run.catch(() => {});
    return run;
  }

  async accept(): Promise<void> {
    const target = this.pendingTabId;
    if (target === undefined) throw new Error('Linked tab is no longer available.');
    await this.tabActivated(target);
  }

  private async switchTo(tabId: number): Promise<void> {
    if (tabId === this.activeTabId || !this.linked.has(tabId)) return;
    await this.acquire(tabId);
    this.activeTabId = tabId;
    if (this.pendingTabId === tabId) this.pendingTabId = undefined;
  }
}
