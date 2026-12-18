import { describe, expect, it } from 'vitest';
import { defaultProoflineSettings } from '../proofline/settings';
import { defaultSharingSettings } from './settings';
import { onboardingSteps } from './onboarding';

describe('side panel onboarding', () => {
  it('counts recording and protected publishing independently of GitHub and AI', () => {
    const settings = defaultSharingSettings();
    const progress = (recorded = false) => onboardingSteps(settings, recorded, 10).map(s => s.done);
    expect(progress()).toEqual([false, false, false, false]);
    settings.cloudflare = {
      apiToken: 'fixture', accountId: 'a'.repeat(32), projectName: 'reports',
      accessAppId: '10000000-0000-4000-8000-000000000001', teamDomain: '',
    };
    expect(progress(true)).toEqual([false, false, false, true]);
    settings.cloudflare.teamDomain = 'org.cloudflareaccess.com';
    expect(progress()).toEqual([false, false, true, false]);
    expect(onboardingSteps(settings, false, 10)[2]?.detail).toBe('Configured');
  });

  it('uses the actual filing default and checks its own token', () => {
    const settings = defaultSharingSettings();
    settings.repositories = [
      { id: '1', repository: 'org/first', token: 'fixture' },
      { id: '2', repository: 'org/second', token: ' ' },
    ];
    const github = () => onboardingSteps(settings, false, 10).slice(0, 2).map(s => s.done);
    settings.lastRepository = 'org/removed';
    expect(github()).toEqual([true, true]);
    settings.lastRepository = 'org/second';
    expect(github()).toEqual([false, true]);
    settings.repositories = [{ id: '1', repository: 'bad', token: 'fixture' }];
    expect(github()).toEqual([false, false]);
  });

  it('requires workspace authorization even when personal credentials exist', () => {
    const settings = defaultSharingSettings();
    settings.repositories = [{ id: '1', repository: 'org/personal', token: 'fixture' }];
    const steps = onboardingSteps(settings, true, 10, 'proofline');
    expect(steps.map(s => s.done)).toEqual([false, false, false, true]);
    expect(steps[0]?.label).toBe('Connect to Proofline');
    expect(steps[2]?.detail).toBeUndefined();
  });

  it('keeps expired workspaces managed and never counts personal repositories for them', () => {
    const settings = defaultSharingSettings();
    settings.repositories = [{ id: '1', repository: 'org/personal', token: 'fixture' }];
    const organization = { id: 'org', login: 'org', name: null, is_personal: false };
    settings.proofline = {
      ...defaultProoflineSettings(), github: 'proofline',
      connection: {
        accessToken: 'fixture', organizationId: 'org', expiresAt: 20,
        account: {
          user: { id: '1', login: 'user' }, organization, organizations: [organization],
          default_organization_id: null, credits: { balance_microcredits: 0, microcredits_per_credit: 1 },
          repositories: [],
        },
      },
    };
    const steps = (now: number) => onboardingSteps(settings, true, now);
    expect(steps(10).map(s => s.done)).toEqual([true, false, false, true]);
    expect(steps(10)[1]?.detail).toContain('No repositories listed');
    settings.proofline.connection!.account.repositories.push({
      id: '2', full_name: 'org/managed', github_repository_id: 2,
    });
    expect(steps(10).every(s => s.done)).toBe(true);
    expect(steps(10)[2]?.detail).toBe('org/managed');
    expect(steps(20).map(s => s.done)).toEqual([false, false, false, true]);
    expect(steps(20)[0]).toMatchObject({ done: false, action: 'proofline' });
    expect(steps(20).some(s => s.action === 'publishing')).toBe(false);
  });
});
