import type { SetupMode } from '../onboarding';
import { validateConfig } from './cloudflare-config';
import { repositoryPath } from './github';
import { configuredRepositories, preferredRepository, type SharingSettings } from './settings';

export interface SetupStep {
  label: string;
  done: boolean;
  action: 'github' | 'publishing' | 'proofline' | 'record';
  detail?: string;
}

function valid(check: () => void): boolean {
  try {
    check();
    return true;
  } catch {
    return false;
  }
}

export function onboardingSteps(
  settings: SharingSettings,
  recorded: boolean,
  now: number,
  mode?: SetupMode,
): SetupStep[] {
  const connection = settings.proofline?.connection;
  const record: SetupStep = { label: 'Record your first session', done: recorded, action: 'record' };
  // Personal destinations cannot satisfy workspace setup before authorization.
  if (mode === 'proofline' && !connection) {
    return [
      { label: 'Connect to Proofline', done: false, action: 'proofline' },
      { label: 'Connect GitHub', done: false, action: 'proofline' },
      { label: 'Select a repository', done: false, action: 'proofline' },
      record,
    ];
  }
  const repositories = configuredRepositories(settings).filter(
    (entry) => valid(() => repositoryPath(entry.repository)),
  );
  const preferred = preferredRepository(settings);
  const selected = repositories.find((entry) => entry.repository === preferred);
  const repository: SetupStep = {
    label: 'Select a repository',
    done: !!selected,
    detail: selected?.repository,
    action: connection ? 'proofline' : 'github',
  };
  if (connection) {
    const active = connection.expiresAt > now;
    const accessible = active && repositories.length > 0;
    return [
      { label: active ? 'Connect to Proofline' : 'Reconnect to Proofline', done: active, action: 'proofline' },
      {
        label: 'Connect GitHub',
        done: accessible,
        action: 'proofline',
        detail: active && !accessible
          ? 'No repositories listed. Check GitHub App access, then select Refresh in Proofline settings.'
          : undefined,
      },
      active ? repository : { ...repository, done: false, detail: undefined },
      record,
    ];
  }

  const configured = !!selected?.token?.trim();
  const publishing = valid(() => validateConfig(settings.cloudflare));
  return [
    { label: 'Configure GitHub', done: configured, action: 'github', detail: configured ? 'Configured' : undefined },
    repository,
    {
      label: 'Set up secure report sharing through Cloudflare',
      done: publishing,
      action: 'publishing',
      detail: publishing ? 'Configured' : undefined,
    },
    record,
  ];
}
