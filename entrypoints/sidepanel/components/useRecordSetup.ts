import { useEffect, useReducer, useRef } from 'react';
import {
  DEFAULT_SETTINGS,
  STORAGE_KEYS,
  detailIndexFromSettings,
  settingsForDetail,
} from '@/lib/session/settings';
import type { CaptureSettings } from '@/lib/session/types';
import {
  loadDefaultSettings,
  loadMicFromStart,
  loadVideoFromStart,
  saveCaptureApiSpec,
  saveCaptureDetail,
  saveMicFromStart,
  saveVideoFromStart,
  useSidepanel,
} from '../store';
import { isTranscriptionConfigured } from './VoiceSetupModal';
interface State {
  busy: boolean;
  localError?: string;
  detail: number;
  customDetail: boolean;
  videoFromStart: boolean;
  micFromStart: boolean;
  apiSpec: boolean;
  open: boolean;
  voiceSetupOpen: boolean;
}
const initial: State = {
  busy: false,
  detail: 2,
  customDetail: false,
  videoFromStart: false,
  micFromStart: false,
  apiSpec: false,
  open: false,
  voiceSetupOpen: false,
};
export function useRecordSetup() {
  const startRecording = useSidepanel((s) => s.startRecording);
  const [state, update] = useReducer(
    (state: State, patch: Partial<State>) => ({ ...state, ...patch }),
    initial,
  );
  const {
    busy,
    localError,
    videoFromStart,
    micFromStart,
    apiSpec,
    open,
    voiceSetupOpen,
  } = state;
  const setBusy = (busy: boolean) => update({ busy });
  const setLocalError = (localError: string | undefined) => update({ localError });
  const setDetail = (detail: number) => update({ detail });
  const setCustomDetail = (customDetail: boolean) => update({ customDetail });
  const setVideoFromStart = (videoFromStart: boolean) => update({ videoFromStart });
  const setMicFromStart = (micFromStart: boolean) => update({ micFromStart });
  const setApiSpec = (apiSpec: boolean) => update({ apiSpec });
  const setOpen = (open: boolean) => update({ open });
  const setVoiceSetupOpen = (voiceSetupOpen: boolean) => update({ voiceSetupOpen });
  const wrapRef = useRef<HTMLDivElement>(null);
  const pendingDetail = useRef<number | undefined>();
  const detailVersion = useRef(0);
  const settingsVersion = useRef(0);
  const detailSave = useRef<Promise<void>>(Promise.resolve());
  const mounted = useRef(false);

  const syncDetail = (settings: CaptureSettings) => {
    const index = detailIndexFromSettings(settings);
    const preset = settingsForDetail(index);
    setDetail(index);
    setCustomDetail(
      !preset ||
        preset.screenshotPolicy !== settings.screenshotPolicy ||
        preset.hoverDwellMs !== settings.hoverDwellMs ||
        preset.inlineBodyCapBytes !== settings.inlineBodyCapBytes ||
        preset.assetBodyCapBytes !== settings.assetBodyCapBytes,
    );
  };

  const reconcileDetail = async (version: number) => {
    const currentSettingsVersion = settingsVersion.current;
    const settings = await loadDefaultSettings();
    if (
      mounted.current &&
      detailVersion.current === version &&
      settingsVersion.current === currentSettingsVersion &&
      pendingDetail.current === undefined
    ) {
      syncDetail(settings);
    }
  };

  useEffect(() => {
    let cancelled = false;
    mounted.current = true;
    const initialVersion = settingsVersion.current;
    const onStorageChanged = (
      changes: { [key: string]: chrome.storage.StorageChange },
      area: string,
    ) => {
      if (area !== 'local' || !changes[STORAGE_KEYS.defaultSettings]) return;
      settingsVersion.current += 1;
      if (pendingDetail.current !== undefined) return;
      const stored = changes[STORAGE_KEYS.defaultSettings]?.newValue as
        | Partial<CaptureSettings>
        | undefined;
      syncDetail({ ...DEFAULT_SETTINGS, ...stored });
    };
    chrome.storage.onChanged.addListener(onStorageChanged);
    void Promise.all([
      loadDefaultSettings(),
      loadVideoFromStart(),
      loadMicFromStart(),
    ]).then(([s, video, mic]) => {
      if (cancelled) return;
      if (settingsVersion.current === initialVersion) syncDetail(s);
      setApiSpec(s.captureApiSpec);
      setVideoFromStart(video);
      setMicFromStart(mic);
    });
    return () => {
      cancelled = true;
      mounted.current = false;
      chrome.storage.onChanged.removeListener(onStorageChanged);
    };
  }, []);

  // Close the popover on an outside click.
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  const record = async () => {
    if (busy) return;
    // Mic will start with the session but no transcription provider is set up
    // yet: offer voice setup BEFORE recording begins. `start()` below re-runs
    // once the modal resolves.
    if (micFromStart && !(await isTranscriptionConfigured())) {
      setVoiceSetupOpen(true);
      return;
    }
    await start();
  };

  const start = async () => {
    if (busy) return;
    setBusy(true);
    setLocalError(undefined);
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tabId = tabs[0]?.id;
      if (typeof tabId !== 'number') {
        setLocalError('No active tab to record.');
        return;
      }
      // Pass the choices explicitly: the storage writes are async, so the
      // override is what makes a quick change-then-Record race-free.
      // From-start video/mic are handled by the background (it reads the
      // persisted switches), so they start reliably even if this panel view
      // unmounts the moment recording begins.
      const res = await startRecording(tabId, {
        ...(pendingDetail.current === undefined
          ? {}
          : settingsForDetail(pendingDetail.current)),
        captureApiSpec: apiSpec,
      });
      if (!res.ok) {
        setLocalError(res.error ?? 'Could not start recording.');
        return;
      }
    } finally {
      setBusy(false);
    }
  };

  const onDetail = (value: number) => {
    const version = ++detailVersion.current;
    settingsVersion.current += 1;
    pendingDetail.current = value;
    setDetail(value);
    setCustomDetail(false);
    const save = detailSave.current.then(() => saveCaptureDetail(value));
    detailSave.current = save.catch(() => undefined);
    void save.then(
      () => {
        if (detailVersion.current === version) {
          pendingDetail.current = undefined;
          void reconcileDetail(version);
        }
      },
      (error: unknown) => {
        if (detailVersion.current === version) {
          pendingDetail.current = undefined;
          setLocalError(error instanceof Error ? error.message : 'Could not save capture settings.');
          void reconcileDetail(version);
        }
      },
    );
  };

  const onVideo = (on: boolean) => {
    setVideoFromStart(on);
    void saveVideoFromStart(on);
  };

  const onMicFromStart = (on: boolean) => {
    setMicFromStart(on);
    void saveMicFromStart(on);
  };

  const onApiSpec = (on: boolean) => {
    setApiSpec(on);
    void saveCaptureApiSpec(on);
  };

  return {
    ...state,
    wrapRef,
    record,
    start,
    onDetail,
    onVideo,
    onMicFromStart,
    onApiSpec,
    setVoiceSetupOpen,
    toggleOptions: () => setOpen(!open),
  };
}
