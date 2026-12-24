import type { TabInfo } from '../session/types';
import { REPLAY_WINDOW_MS } from './buffer';

type Visit = Pick<TabInfo, 'tabId' | 'url' | 'attachedAt' | 'detachedAt'>;

// Single-page apps can change the URL thousands of times without leaving a tab.
const MAX_VISITS = 512;
export const MAX_URL_LENGTH = 4096;

/** The caller redacts each URL using its capture settings before handing it to replay. */
export class ReplayTabHistory {
  private visits: Visit[] = [];

  visit(tabId: number, url: string, now: number): void {
    this.prune(now - REPLAY_WINDOW_MS);
    url = url.slice(0, MAX_URL_LENGTH);
    const last = this.visits.at(-1);
    if (last && last.detachedAt === undefined) {
      if (last.tabId === tabId && last.url === url) return;
      if (last.attachedAt === now) this.visits.pop();
      else last.detachedAt = now;
    }
    this.visits.push({ tabId, url, attachedAt: now });
    if (this.visits.length > MAX_VISITS) this.visits.shift();
  }

  close(tabId: number, now: number): void {
    this.prune(now - REPLAY_WINDOW_MS);
    const last = this.visits.at(-1);
    if (last?.tabId === tabId && last.detachedAt === undefined) last.detachedAt = now;
  }

  /** A URL remains relevant while its page is still visible at the cutoff. */
  prune(cutoff: number): void {
    const first = this.visits.findIndex(v => v.detachedAt === undefined || v.detachedAt > cutoff);
    if (first < 0) return this.clear();
    if (first > 0) this.visits.splice(0, first);
    const oldest = this.visits[0]!;
    oldest.attachedAt = Math.max(oldest.attachedAt, cutoff);
  }

  initialUrl(start: number): string {
    return this.visits.find(v => v.detachedAt === undefined || v.detachedAt > start)?.url ?? '';
  }

  snapshot(start: number, end: number): TabInfo[] {
    this.prune(end - REPLAY_WINDOW_MS);
    const tabs: TabInfo[] = [];
    for (const visit of this.visits) {
      if (visit.attachedAt > end) break;
      if (visit.detachedAt !== undefined && visit.detachedAt <= start) continue;
      const attachedAt = Math.max(start, visit.attachedAt);
      const detachedAt = Math.min(end, visit.detachedAt ?? end);
      const last = tabs.at(-1);
      // Keep the latest URL per continuous tab visit. The timeline holds individual navigations.
      if (last?.tabId === visit.tabId && last.detachedAt === attachedAt) {
        last.url = visit.url;
        last.detachedAt = detachedAt;
      } else {
        tabs.push({
          tabId: visit.tabId, url: visit.url, title: '', attachedAt, detachedAt,
          attached: false, role: tabs.length ? 'adopted' : 'primary',
        });
      }
    }
    return tabs;
  }

  clear(): void { this.visits = []; }
}
