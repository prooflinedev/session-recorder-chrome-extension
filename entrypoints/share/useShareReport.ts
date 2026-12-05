import { PROOFLINE_SETTINGS_KEY } from '@/lib/proofline/settings';
import { publishProoflineReport } from '@/lib/proofline/reports';
import { prooflineRequest } from '@/lib/proofline/client';
import { samePublication, isProoflinePublication, publicationUrl, publicationReady } from '@/lib/sharing/draft';
import { useEffect, useReducer, useRef } from 'react';
import { getAssets, getEvents, getSession } from '@/lib/storage';
import type { BuildBundleInput } from '@/lib/export/bundle';
import type { VerbosityLevel } from '@/lib/session/types';
import { buildHostedReport } from '@/lib/sharing/report';
import {
  deletePublishedReport,
  publishReport,
  validateFiles,
  waitForDeployment,
} from '@/lib/sharing/cloudflare';
import {
  loadSharingSettings,
  rememberRepository,
  LAST_REPOSITORY_KEY,
  SHARING_KEY,
  SUMMARY_PROVIDERS,
} from '@/lib/sharing/settings';
import {
  errorMessage,
  initialDraft,
  REPORT_LEVELS,
  withContractResult,
  type Publication,
  type SavedDraft,
} from '@/lib/sharing/draft';
import {
  generateConfiguredSummary,
  summaryEvidence,
  type IssueDraft,
} from '@/lib/sharing/summary';
import { fileIssue } from '@/lib/sharing/file-issue';
import { issueBody, repositoryPath } from '@/lib/sharing/github';
import { initialShareState, shareReducer, type ShareState } from './reducer';

type Recording = Omit<BuildBundleInput, 'level'>;
class DraftConflictError extends Error {}
class UnsavedDraftError extends Error {}

export function useShareReport(sessionId: string, initialLevel: VerbosityLevel) {
  const [state, dispatch] = useReducer(shareReducer, initialLevel, initialShareState);
  const recording = useRef<Recording>();
  const operation = useRef<AbortController>();
  const preparation = useRef(0);
  const writes = useRef<Promise<void>>(Promise.resolve());
  const pendingDraft = useRef<Partial<IssueDraft>>({});
  const draftBaseline = useRef<IssueDraft>();
  const draftConflictPending = useRef(false);
  const pendingPatch = useRef<Partial<SavedDraft>>({});
  const pendingContract = useRef<{ value?: string; expected?: string; revision: number }>();
  const contractBaseline = useRef<string>();
  const contractRevision = useRef(0);
  const saveFailed = useRef(false);
  const generatedPending = useRef(false);
  const preparingLevel = useRef<VerbosityLevel>(initialLevel);
  const draftKey = `shareDraft:${sessionId}`;
  const progress = (message: string) => dispatch({ type: 'progress', message });

  async function prepare(data: Recording, level: VerbosityLevel) {
    const revision = ++preparation.current;
    preparingLevel.current = level;
    dispatch({ type: 'prepare', level });
    try {
      const files = await buildHostedReport({ ...data, level });
      if (revision !== preparation.current) return;
      const evidence = summaryEvidence(
        data.session,
        data.events,
        data.assets.map(({ blob: _blob, ...meta }) => meta),
      );
      dispatch({ type: 'prepared', files, evidence });
    } catch (error) {
      if (revision === preparation.current)
        dispatch({ type: 'error', message: errorMessage(error) });
    }
  }

  // The sole effect owns the browser lifecycle: initial load, external settings
  // changes and cancellation. User actions explicitly prepare/save/run below.
  useEffect(() => {
    let active = true;
    let latestDuringLoad: SavedDraft | undefined;
    void (async () => {
      if (!sessionId) throw new Error('Open Share report from a recorded session.');
      const [session, settings, saved, events, assets] = await Promise.all([
        getSession(sessionId),
        loadSharingSettings(),
        chrome.storage.local.get(draftKey),
        getEvents(sessionId),
        getAssets(sessionId),
      ]);
      if (!session)
        throw new Error('This recording is no longer stored in this browser.');
      if (session.status !== 'stopped')
        throw new Error('Stop the recording before sharing it.');
      if (!active) return;
      const draft = latestDuringLoad ?? (saved[draftKey] as SavedDraft | undefined);
      draftBaseline.current = { ...(draft?.draft ?? initialDraft(session.name)) };
      contractBaseline.current = draft?.contractResult;
      recording.current = { session, events, assets };
      dispatch({ type: 'loaded', session, settings, saved: draft });
      await prepare(recording.current, draft?.publication?.level ?? initialLevel);
    })().catch((error) => {
      if (active) dispatch({ type: 'error', message: errorMessage(error) });
    });
    const changed = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) => {
      if (area === 'local' && changes[draftKey]?.newValue) {
        const saved = changes[draftKey].newValue as SavedDraft;
        if (!recording.current) latestDuringLoad = saved;
        if (!pendingContract.current) contractBaseline.current = saved.contractResult;
        if (draftBaseline.current) {
          for (const field of ['title', 'body'] as const) {
            if (pendingDraft.current[field] === undefined) draftBaseline.current[field] = saved.draft[field];
          }
        }
        refreshSaved(saved);
      }
      if (area === 'local' && (changes[SHARING_KEY] || changes[LAST_REPOSITORY_KEY] || changes[PROOFLINE_SETTINGS_KEY]))
        void loadSharingSettings()
          .then((settings) => {
            if (active) dispatch({ type: 'settings', settings });
          })
          .catch(() => {
            if (active)
              dispatch({
                type: 'error',
                message: 'Could not reload sharing settings.',
              });
          });
    };
    chrome.storage.onChanged.addListener(changed);
    return () => {
      active = false;
      ++preparation.current;
      operation.current?.abort();
      chrome.storage.onChanged.removeListener(changed);
    };
  }, [sessionId, initialLevel, draftKey]);

  /** Serialize explicit writes so typing and deployment creation cannot race. */
  function persist(next: SavedDraft): Promise<void> {
    const write = writes.current.then(() =>
      chrome.storage.local.set({ [draftKey]: next }),
    );
    writes.current = write.catch(() => {});
    return write;
  }
  function snapshot(patch: Partial<SavedDraft> = {}): SavedDraft {
    return {
      draft: state.draft,
      repository: state.repository,
      publication: state.publication,
      draftSource: state.draftSource,
      issue: state.issue,
      attempt: state.attempt,
      summaryRequestId: state.summaryRequestId,
      contractResult: state.contractResult,
      ...patch,
    };
  }
  function refreshSaved(saved: SavedDraft) {
    const locked = !!(saved.attempt || saved.issue);
    if (locked && (Object.keys(pendingDraft.current).length || Object.keys(pendingPatch.current).length || pendingContract.current)) {
      if (Object.keys(pendingDraft.current).length) {
        dispatch({ type: 'recover-text', draft: { ...saved.draft, ...pendingDraft.current } });
      }
      draftBaseline.current = { ...saved.draft };
      contractBaseline.current = saved.contractResult;
      pendingDraft.current = {};
      pendingPatch.current = {};
      pendingContract.current = undefined;
      generatedPending.current = false;
      draftConflictPending.current = false;
      saveFailed.current = false;
      dispatch({ type: 'unsaved', value: false });
      dispatch({ type: 'error', message: 'The filing state changed in another tab. Local edits were not applied to the filed or pending issue.' });
    }
    const draftSource = generatedPending.current ? 'generated' : pendingDraft.current.body !== undefined ? 'edited'
      : pendingDraft.current.title !== undefined && (saved.draftSource ?? 'initial') === 'initial'
        ? 'title-edited' : saved.draftSource;
    dispatch({
      type: 'saved',
      saved: { ...saved, ...pendingPatch.current, draft: { ...saved.draft, ...pendingDraft.current }, draftSource },
    });
    const level = saved.publication?.level;
    if (level && level !== preparingLevel.current && recording.current)
      void prepare(recording.current, level);
  }
  async function waitForEdits(signal: AbortSignal) {
    signal.throwIfAborted();
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        writes.current,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
    signal.throwIfAborted();
    if (saveFailed.current)
      throw new UnsavedDraftError('An edit was not saved. Review the draft and retry the edit before continuing.');
  }
  function persistEdit(
    patch: Partial<SavedDraft>,
    draftPatch?: Partial<IssueDraft>,
    contractChange?: { value?: string },
  ) {
    const initial = snapshot();
    pendingPatch.current = { ...pendingPatch.current, ...patch };
    if (draftPatch) pendingDraft.current = { ...pendingDraft.current, ...draftPatch };
    if (contractChange) {
      pendingContract.current = {
        value: contractChange.value,
        expected: pendingContract.current?.expected ?? contractBaseline.current,
        revision: ++contractRevision.current,
      };
    }
    const write = writes.current.then(() =>
      navigator.locks.request(draftKey, async () => {
        const stored = (await chrome.storage.local.get(draftKey))[draftKey] as
          SavedDraft | undefined;
        const latest = stored ?? { ...initial, draft: draftBaseline.current ?? initial.draft };
        const contract = pendingContract.current;
        const edits = { ...pendingDraft.current };
        const fields = { ...pendingPatch.current };
        if (latest.issue || latest.attempt) {
          refreshSaved(latest);
          return;
        }
        if (!contract && !Object.keys(edits).length && !Object.keys(fields).length) return;
        if (draftConflictPending.current)
          throw new DraftConflictError('The draft changed in another tab. Your edits are unsaved. Retry saving to apply them.');
        const conflictingField = (['title', 'body'] as const).find(field =>
          edits[field] !== undefined && draftBaseline.current && latest.draft[field] !== draftBaseline.current[field],
        );
        if (conflictingField) {
          draftConflictPending.current = true;
          draftBaseline.current = { ...latest.draft };
          refreshSaved(latest);
          throw new DraftConflictError('The draft changed in another tab. Your edits are unsaved. Retry saving to apply them.');
        }
        if (contract && latest.contractResult !== contract.expected) {
          pendingContract.current = undefined;
          contractBaseline.current = latest.contractResult;
          refreshSaved(latest);
          dispatch({ type: 'error', message: 'The contract result changed in another tab. Review it and add or remove the result again if needed.' });
        }
        if (!pendingContract.current && !Object.keys(edits).length && !Object.keys(fields).length) {
          saveFailed.current = false;
          dispatch({ type: 'unsaved', value: false });
          return;
        }
        const saved: SavedDraft = { ...latest, ...fields };
        // An earlier write may have failed. Include those unsaved edits too.
        if (Object.keys(edits).length) {
          saved.draft = { ...latest.draft, ...edits };
          const currentSource = latest.draftSource ?? (stored ? 'edited' : 'initial');
          saved.draftSource = generatedPending.current ? 'generated' : edits.body !== undefined ? 'edited'
            : currentSource === 'initial' ? 'title-edited' : currentSource;
        }
        const applyContract = contract && contract === pendingContract.current;
        if (applyContract) saved.contractResult = contract.value;
        const update: Record<string, unknown> = { [draftKey]: saved };
        if (fields.repository !== undefined) {
          try { update[LAST_REPOSITORY_KEY] = repositoryPath(fields.repository); }
          catch { /* An incomplete repository belongs only to this draft. */ }
        }
        await chrome.storage.local.set(update);
        draftBaseline.current = { ...saved.draft };
        if (pendingPatch.current.repository === fields.repository) delete pendingPatch.current.repository;
        for (const field of ['title', 'body'] as const) {
          if (pendingDraft.current[field] === edits[field]) delete pendingDraft.current[field];
        }
        if (applyContract) {
          contractBaseline.current = saved.contractResult;
          if (pendingContract.current?.revision === contract.revision) pendingContract.current = undefined;
          else if (pendingContract.current) pendingContract.current.expected = saved.contractResult;
        }
        if (!Object.keys(pendingDraft.current).length && !Object.keys(pendingPatch.current).length && !pendingContract.current) {
          generatedPending.current = false;
          saveFailed.current = false;
          dispatch({ type: 'unsaved', value: false });
        }
        refreshSaved(saved);
      }),
    );
    writes.current = write.catch((error: unknown) => {
      saveFailed.current = true;
      dispatch({
        type: 'unsaved',
        value: true,
        message: error instanceof DraftConflictError
          ? error.message
          : 'Could not save this draft locally. Keep this tab open and retry your edit.',
      });
    });
  }
  function editDraft(patch: Partial<IssueDraft>) {
    if (operation.current || state.issue || state.attempt) return;
    generatedPending.current = false;
    const draft = { ...state.draft, ...patch };
    const draftSource =
      patch.body !== undefined
        ? 'edited'
        : state.draftSource === 'initial'
          ? 'title-edited'
          : state.draftSource;
    dispatch({ type: 'draft', draft, source: draftSource });
    persistEdit({}, patch);
  }
  function setContractResult(result?: string) {
    if (operation.current || state.issue || state.attempt) return;
    persistEdit({}, undefined, { value: result });
  }
  function editRepository(repository: string) {
    if (operation.current || state.attempt || state.issue) return;
    dispatch({ type: 'repository', repository });
    persistEdit({ repository });
  }
  async function remember(publication?: Publication) {
    // A publication can already exist remotely, even if a local edit failed.
    await writes.current;
    await navigator.locks.request(draftKey, async () => {
      const stored = (await chrome.storage.local.get(draftKey))[draftKey] as SavedDraft | undefined;
      await chrome.storage.local.set({ [draftKey]: { ...(stored ?? snapshot()), publication } });
      dispatch({ type: 'publication', publication });
    });
  }
  async function run(
    kind: ShareState['operation'],
    task: (signal: AbortSignal) => Promise<void>,
  ) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    dispatch({ type: 'start', operation: kind });
    try {
      await task(controller.signal);
    } catch (error) {
      if (error instanceof UnsavedDraftError && !controller.signal.aborted) {
        dispatch({ type: 'unsaved', value: true, message: error.message });
      } else {
        dispatch({
          type: 'error',
          message: controller.signal.aborted
            ? 'Cancelled. Saved drafts and published reports are kept. If GitHub received the request, use Check GitHub issue before retrying.'
            : errorMessage(error),
        });
      }
    } finally {
      operation.current = undefined;
      dispatch({ type: 'finish' });
    }
  }
  async function publishedConfig() {
    const current = (await loadSharingSettings()).cloudflare;
    const publication = state.publication;
    if (!publication || isProoflinePublication(publication)) throw new Error('No Cloudflare deployment to manage.');
    if (current.accountId !== publication.destination.accountId)
      throw new Error(
        'Select this report’s Cloudflare account in settings to manage its deployment.',
      );
    return { ...publication.destination, apiToken: current.apiToken };
  }
  function generate() {
    return run('summary', async (signal) => {
      await waitForEdits(signal);
      if (state.issue || state.attempt)
        throw new DraftConflictError('This issue is already filed or awaiting recovery.');
      await navigator.locks.request(draftKey, { signal }, async () => {
        const latest = (await chrome.storage.local.get(draftKey))[draftKey] as SavedDraft | undefined;
        signal.throwIfAborted();
        if (latest?.issue || latest?.attempt) {
          refreshSaved(latest);
          throw new DraftConflictError('This issue is already filed or awaiting recovery.');
        }
        if (latest && (latest.draft.title !== state.draft.title || latest.draft.body !== state.draft.body)) {
          refreshSaved(latest);
          throw new DraftConflictError('The saved draft changed. Review it before generating a summary.');
        }
      });
      const config = await loadSharingSettings();
      signal.throwIfAborted();
      progress('Generating issue summary…');
      const draft = await generateConfiguredSummary(
        config,
        state.evidence,
        signal,
      );
      signal.throwIfAborted();
      await waitForEdits(signal);
      await navigator.locks.request(draftKey, { signal }, async () => {
        const stored = (await chrome.storage.local.get(draftKey))[draftKey] as SavedDraft | undefined;
        signal.throwIfAborted();
        const latest = stored ?? snapshot();
        if (latest.issue || latest.attempt || latest.draft.title !== state.draft.title || latest.draft.body !== state.draft.body) {
          refreshSaved(latest);
          throw new Error('The saved draft changed while generating the summary. Review the latest draft.');
        }
        signal.throwIfAborted();
        const saved: SavedDraft = { ...latest, draft, draftSource: 'generated' };
        try {
          await chrome.storage.local.set({ [draftKey]: saved });
        } catch {
          draftBaseline.current = { ...latest.draft };
          pendingDraft.current = { ...draft };
          generatedPending.current = true;
          saveFailed.current = true;
          refreshSaved(latest);
          throw new UnsavedDraftError('Summary generated but not saved. Keep this tab open and retry saving.');
        }
        draftBaseline.current = { ...draft };
        refreshSaved(saved);
      });
      progress('Summary ready.');
    });
  }
  function publish() {
    return run('publish', async (signal) => {
      await waitForEdits(signal);
      if (!state.files.length) throw new Error('The report is still preparing.');
      const settings = await loadSharingSettings();
      if (settings.proofline?.publishing === 'proofline' || (state.publication && isProoflinePublication(state.publication))) {
        await publishProoflineReport(settings.proofline!, state.files, state.draft.title, state.level, state.publication, remember, progress, signal);
        progress('Private report published.');
        return;
      }
      const config = settings.cloudflare;
      const { apiToken: _secret, ...destination } = config;
      const deployment = await publishReport(
        config,
        state.files,
        progress,
        signal,
        (d) => remember({ deployment: d, destination, level: state.level }),
      );
      await remember({ deployment, destination, level: state.level });
      progress('Report published. File a GitHub issue to share its link.');
    });
  }
  function checkDeployment() {
    if (state.publication && isProoflinePublication(state.publication)) return publish();
    return run('check', async (signal) => {
      if (!state.publication || isProoflinePublication(state.publication)) return;
      const deployment = await waitForDeployment(
        await publishedConfig(),
        state.publication.deployment,
        progress,
        signal,
      );
      await remember({ ...state.publication, deployment });
      progress('Report published.');
    });
  }
  function unpublish() {
    return run('delete', async signal => navigator.locks.request(draftKey, { signal }, async () => {
      if (!state.publication || !state.confirmingDelete) return;
      const saved = (await chrome.storage.local.get(draftKey))[draftKey] as SavedDraft | undefined;
      if (!saved || !samePublication(saved.publication, state.publication)) {
        dispatch({ type: 'confirm-delete', confirming: false });
        if (saved) refreshSaved(saved);
        throw new Error('The publication changed. Review the current report before deleting it.');
      }
      signal.throwIfAborted();
      if (isProoflinePublication(state.publication)) {
        const settings = await loadSharingSettings();
        if (settings.proofline?.connection?.organizationId !== state.publication.organizationId) throw new Error('Reconnect the original Proofline workspace to delete this report.');
        await prooflineRequest(settings.proofline, `/reports/${state.publication.id}`, { method: 'DELETE', signal });
      } else {
        const config = await publishedConfig();
        signal.throwIfAborted();
        await deletePublishedReport(config, state.publication.deployment.id);
      }
      await chrome.storage.local.set({ [draftKey]: { ...saved, publication: undefined } });
      dispatch({ type: 'publication' });
      progress('Report deleted. Local recording kept.');
    }));
  }
  const finalBody = state.publication && publicationReady(state.publication)
    ? issueBody(withContractResult(state.draft, state.contractResult), publicationUrl(state.publication))
    : '';
  function submitIssue() {
    return run('github', async (signal) => {
      await waitForEdits(signal);
      await navigator.locks.request(
        draftKey,
        { mode: 'exclusive', signal },
        async () => {
          const stored = (await chrome.storage.local.get(draftKey))[draftKey] as
            SavedDraft | undefined;
          const saved = stored ? { ...stored, repository: stored.repository || state.repository } : snapshot();
          if (stored && (saved.draft.title !== state.draft.title || saved.draft.body !== state.draft.body ||
            saved.repository !== state.repository || saved.contractResult !== state.contractResult ||
            saved.attempt?.id !== state.attempt?.id || saved.issue?.number !== state.issue?.number ||
            JSON.stringify(saved.publication) !== JSON.stringify(state.publication))) {
            refreshSaved(saved);
            throw new DraftConflictError('The saved draft changed. Review it before filing the issue.');
          }
          await rememberRepository(saved.attempt?.repository ?? saved.repository);
          const result = await fileIssue({
            saved,
            settings: await loadSharingSettings(),
            files: state.files,
            evidence: state.evidence,
            level: state.level,
            signal,
            progress,
            stage: (stage) => dispatch({ type: 'stage', stage }),
            save: async (next) => {
              await persist(next);
              dispatch({ type: 'saved', saved: next });
            },
          });
          dispatch({ type: 'saved', saved: result });
          progress(`Issue #${result.issue!.number} created.`);
          await chrome.tabs.create({ url: result.issue!.url });
        },
      );
    });
  }
  function copyIssue() {
    return run('copy', async signal => {
      await waitForEdits(signal);
      const saved = (await chrome.storage.local.get(draftKey))[draftKey] as SavedDraft | undefined;
      signal.throwIfAborted();
      if (saved && (saved.draft.title !== state.draft.title || saved.draft.body !== state.draft.body ||
        saved.contractResult !== state.contractResult ||
        JSON.stringify(saved.publication) !== JSON.stringify(state.publication))) {
        refreshSaved(saved);
        throw new DraftConflictError('The saved draft changed. Review it before copying the issue.');
      }
      await navigator.clipboard.writeText(finalBody);
      progress('Issue Markdown copied.');
    });
  }
  let publishLimit = '';
  try {
    if (state.files.length) validateFiles(state.files);
  } catch (error) {
    publishLimit = errorMessage(error);
  }
  return {
    state,
    finalBody,
    publishLimit,
    busy: state.operation !== 'idle',
    ready: publicationReady(state.publication),
    provider: SUMMARY_PROVIDERS.find((p) => p.id === state.settings.provider)!,
    totalBytes: state.files.reduce(
      (sum, f) =>
        sum + (f.bytes?.byteLength ?? new TextEncoder().encode(f.text ?? '').length),
      0,
    ),
    levels: REPORT_LEVELS,
    recording: recording.current,
    actions: {
      setContractResult,
      retrySave: () => { draftConflictPending.current = false; persistEdit({}); },
      editDraft,
      editRepository,
      generate,
      publish,
      checkDeployment,
      unpublish,
      submitIssue,
      copyIssue,
      changeLevel: (level: VerbosityLevel) => {
        if (recording.current && !state.publication && !operation.current)
          void prepare(recording.current, level);
      },
      confirmDelete: (confirming: boolean) =>
        dispatch({ type: 'confirm-delete', confirming }),
      cancel: () => {
        if (operation.current) {
          dispatch({ type: 'cancel' });
          operation.current.abort();
        }
      },
    },
  };
}
