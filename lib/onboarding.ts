export const ONBOARDING_KEY = 'onboarding';
export const RECORDED_KEY = 'onboardingRecorded';

export type SetupMode = 'proofline' | 'standalone';
export interface SetupPreference {
  screen: 'new' | 'welcome' | 'setup' | 'dashboard';
  mode?: SetupMode;
}

export function saveSetup(preference: SetupPreference) {
  return chrome.storage.local.set({ [ONBOARDING_KEY]: preference });
}
