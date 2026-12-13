import { useEffect, useState } from 'react';
import { ONBOARDING_KEY, RECORDED_KEY, saveSetup, type SetupPreference } from '@/lib/onboarding';
import { PROOFLINE_SETTINGS_KEY } from '@/lib/proofline/settings';
import { LAST_REPOSITORY_KEY, SHARING_KEY, loadSharingSettings } from '@/lib/sharing/settings';
import { onboardingSteps, type SetupStep } from '@/lib/sharing/onboarding';

const keys = [ONBOARDING_KEY, RECORDED_KEY, SHARING_KEY, LAST_REPOSITORY_KEY, PROOFLINE_SETTINGS_KEY];

interface Snapshot {
  preference: SetupPreference;
  connected: boolean;
  steps: SetupStep[];
}

export function useOnboarding(recorded: boolean) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>();
  const [error, setError] = useState('');
  useEffect(() => {
    let revision = 0;
    let timer: number | undefined;
    async function load() {
      const request = ++revision;
      try {
        const [settings, flags] = await Promise.all([
          loadSharingSettings(),
          chrome.storage.local.get([ONBOARDING_KEY, RECORDED_KEY]),
        ]);
        if (request !== revision) return;
        const preference: SetupPreference = flags[ONBOARDING_KEY] ?? { screen: 'dashboard' };
        const connection = settings.proofline?.connection;
        const now = Date.now();
        window.clearTimeout(timer);
        if (connection && connection.expiresAt > now) {
          timer = window.setTimeout(load, Math.min(connection.expiresAt - now, 2_147_483_647));
        }
        const steps = onboardingSteps(settings, recorded || !!flags[RECORDED_KEY], now, preference.mode);
        setSnapshot({ preference, connected: !!connection, steps });
        if (recorded && !flags[RECORDED_KEY]) {
          void chrome.storage.local.set({ [RECORDED_KEY]: true }).catch(() => {});
        }
      } catch {
        // Optional setup must never block the recorder.
        if (request === revision) setSnapshot(null);
      }
    }
    function changed(changes: Record<string, chrome.storage.StorageChange>, area: string) {
      if (area === 'local' && keys.some((key) => changes[key])) void load();
    }
    chrome.storage.onChanged.addListener(changed);
    void load();
    return () => {
      revision++;
      window.clearTimeout(timer);
      chrome.storage.onChanged.removeListener(changed);
    };
  }, [recorded]);

  function navigate(preference: SetupPreference) {
    setError('');
    void saveSetup(preference).catch(() => {
      if (preference.screen === 'dashboard') setSnapshot(null);
      else setError('Could not save setup. Try again or skip for now.');
    });
  }

  return { snapshot, navigate, error };
}
