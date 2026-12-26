import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  configuredRepositories, defaultSharingSettings, loadSharingSettings,
  preferredRepository, rememberRepository, saveSharingSettings, tokenForRepository,
  SHARING_KEY, LAST_REPOSITORY_KEY,
} from './settings';

afterEach(() => vi.unstubAllGlobals());
describe('repository settings', () => {
  it('migrates a legacy repository without losing its token', async () => {
    const stored: Record<string, unknown> = {
      [SHARING_KEY]: { repository: 'owner/first', githubToken: 'old-token' },
      [LAST_REPOSITORY_KEY]: 'owner/first',
    };
    vi.stubGlobal('chrome', { storage: { local: {
      get: vi.fn(async () => stored),
      setAccessLevel: vi.fn(),
      set: vi.fn(async (value) => Object.assign(stored, value)),
    } } });
    const settings = await loadSharingSettings();
    expect(settings.repositories).toEqual([{ id: 'legacy', repository: 'owner/first', token: 'old-token' }]);
    vi.stubGlobal('navigator', { locks: { request: (_key: string, run: () => Promise<void>) => run() } });
    await saveSharingSettings('github', settings);
    expect((await loadSharingSettings()).repositories[0]?.token).toBe('old-token');
    expect((stored[SHARING_KEY] as { githubToken: string }).githubToken).toBe('');
    await rememberRepository('https://github.com/owner/second');
    expect(stored[LAST_REPOSITORY_KEY]).toBe('owner/second');
    expect(configuredRepositories({ repository: '', githubToken: '' })).toEqual([]);
  });

  it('merges concurrent saves from three independent settings snapshots', async () => {
    const stored: Record<string, unknown> = {};
    vi.stubGlobal('chrome', { storage: { local: {
      get: async () => structuredClone(stored),
      setAccessLevel: vi.fn(),
      set: async (value: object) => Object.assign(stored, structuredClone(value)),
    } } });
    let queue = Promise.resolve();
    vi.stubGlobal('navigator', { locks: {
      request(key: string, run: () => Promise<void>) {
        expect(key).toBe(SHARING_KEY);
        queue = queue.then(run);
        return queue;
      },
    } });
    const github = defaultSharingSettings();
    github.repositories = [{ id: 'one', repository: 'demo/checkout', token: 'test-token' }];
    const publishing = defaultSharingSettings();
    publishing.cloudflare.projectName = 'reports';
    const summaries = defaultSharingSettings();
    summaries.models.openai.model = 'demo-model';

    await Promise.all([
      saveSharingSettings('github', github),
      saveSharingSettings('publishing', publishing),
      saveSharingSettings('summaries', summaries),
    ]);
    expect(stored[SHARING_KEY]).toMatchObject({
      repositories: github.repositories,
      cloudflare: publishing.cloudflare,
      models: summaries.models,
      provider: summaries.provider,
    });
  });

  it('does not send another repository’s credential or override a chosen repository', () => {
    const settings = defaultSharingSettings();
    settings.repositories = [
      { id: 'a', repository: 'owner/first', token: 'first-token' },
      { id: 'b', repository: 'team/second', token: 'second-token' },
    ];
    settings.lastRepository = 'team/second';
    expect(preferredRepository(settings)).toBe('team/second');
    expect(tokenForRepository(settings, 'TEAM/second')).toBe('second-token');
    expect(() => tokenForRepository(settings, 'team/unknown')).toThrow('Add a GitHub token');
    settings.repositories.pop();
    expect(preferredRepository(settings)).toBe('owner/first');
  });
});
