import { PROOFLINE_SETTINGS_KEY } from '@/lib/proofline/settings';
import { publishProoflineReport } from '@/lib/proofline/reports';
import { ProoflineAiCancelledError, ProoflineAiFailedError } from '@/lib/proofline/ai';
import { prooflineRequest } from '@/lib/proofline/client';
import { isProoflinePublication, publicationUrl, publicationReady } from '@/lib/sharing/draft';
import { useEffect, useReducer, useRef } from 'react';
import { getAssets, getEvents, getSession } from '@/lib/storage';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { prepareReportFromParams, scopeDraftKey } from '@/lib/export/report-data';
import { parseReportScope, parseReportScopeParams } from '@/lib/export/report-scope';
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
  REPORT_LEVELS,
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

export function useShareReport(sessionId: string, initialLevel: VerbosityLevel, params: URLSearchParams) {
  const [state, dispatch] = useReducer(shareReducer, initialLevel, initialShareState);
  const recording = useRef<Recording>();
  const operation = useRef<AbortController>();
  const preparation = useRef(0);
  const writes = useRef<Promise<void>>(Promise.resolve());
  const draftKey = useRef('');
  const selectedRevision = useRef<string>();
  const savedRevision = useRef<string>();
  const progress = (message: string) => dispatch({ type: 'progress', message });

  async function prepare(data: Recording, level: VerbosityLevel) {
    const revision = ++preparation.current;
    dispatch({ type: 'prepare', level });
    try {
      const files = await buildHostedReport({ ...data, level });
      if (revision !== preparation.current) return;
      if (data.selection) {
        const manifest = files.map(({ path, bytes, text }) => [path, bytesToHex(sha256(bytes ?? utf8ToBytes(text ?? '')))]);
        selectedRevision.current = bytesToHex(sha256(utf8ToBytes(JSON.stringify(manifest))));
        if (savedRevision.current && savedRevision.current !== selectedRevision.current) {
          throw new Error('This selection has changed since publication began. Open a new selection to publish it.');
        }
      }
      const evidence = summaryEvidence(
        data.session,
        data.events,
        data.assets.map(({ blob: _blob, ...meta }) => meta),
        data.selection,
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
    void (async () => {
      if (!sessionId) throw new Error('Open Share report from a recorded session.');
      const [session, settings, events, assets] = await Promise.all([
        getSession(sessionId),
        loadSharingSettings(),
        getEvents(sessionId),
        getAssets(sessionId),
      ]);
      if (!session) {
        const scope = parseReportScopeParams(params);
        const key = scopeDraftKey({ id: sessionId }, scope);
        const stored = (await chrome.storage.local.get(key))[key] as SavedDraft | undefined;
        if (!active) return;
        if (scope.kind !== 'range' || !(stored?.attempt || stored?.issue))
          throw new Error('This recording is no longer stored in this browser.');
        draftKey.current = key;
        dispatch({ type: 'recovery', settings, saved: stored });
        return;
      }
      if (session.status !== 'stopped')
        throw new Error('Stop the recording before sharing it.');
      const scope = parseReportScope(params, session);
      const data = prepareReportFromParams(session, events, assets, params);
      const key = scopeDraftKey(session, scope);
      const saved = await chrome.storage.local.get(key);
      if (!active) return;
      draftKey.current = key;
      const draft = saved[key] as SavedDraft | undefined;
      savedRevision.current = draft?.selectedRevision;
      recording.current = data;
      dispatch({ type: 'loaded', session: data.session, settings, saved: draft });
      await prepare(data, draft?.publication?.level ?? draft?.selectedLevel ?? initialLevel);
    })().catch((error) => {
      if (active) dispatch({ type: 'error', message: errorMessage(error) });
    });
    const changed = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) => {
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
  }, [sessionId, initialLevel, params]);

  // Checkpoints run inside the draft lock. Waiting on the edit queue here
  // would deadlock if an edit is already waiting to acquire the same lock.
  async function persist(next: SavedDraft): Promise<void> {
    await chrome.storage.local.set({ [draftKey.current]: next });
    savedRevision.current = next.selectedRevision;
    dispatch({ type: 'saved', saved: next });
  }

  function checkpoint(next: SavedDraft): SavedDraft {
    if (!recording.current?.selection) return next;
    const pinned = !!(next.publication || next.attempt || next.summaryRequestId);
    return {
      ...next,
      selectedRevision: pinned ? selectedRevision.current ?? next.selectedRevision : undefined,
      selectedLevel: pinned ? state.level : undefined,
    };
  }

  async function withDraftLock(signal: AbortSignal, task: (base: SavedDraft) => Promise<void>) {
    await writes.current;
    await navigator.locks.request(draftKey.current, { signal }, async () => {
      const stored = (await chrome.storage.local.get(draftKey.current))[draftKey.current] as SavedDraft | undefined;
      signal.throwIfAborted();
      await task(stored ?? snapshot());
    });
  }

  function assertCurrentPublication(base: SavedDraft) {
    if (JSON.stringify(base.publication) !== JSON.stringify(state.publication)) {
      throw new Error('The saved publication changed in another tab. Reload this page to continue.');
    }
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
      summaryOrganizationId: state.summaryOrganizationId,
      selectedRevision: savedRevision.current,
      selectedLevel: savedRevision.current ? state.level : undefined,
      ...patch,
    };
  }
  function persistEdit(next: SavedDraft) {
    const edited = snapshot(next);
    const write = writes.current.then(() =>
      navigator.locks.request(draftKey.current, async () => {
        const stored = (await chrome.storage.local.get(draftKey.current))[draftKey.current] as
          SavedDraft | undefined;
        // Another share tab may already have filed the issue while this tab was editing.
        const saved = stored
          ? {
              ...edited,
              repository: stored.attempt?.repository ?? stored.issue?.repository ?? edited.repository,
              publication: stored.publication,
              summaryRequestId: stored.summaryRequestId,
              summaryOrganizationId: stored.summaryOrganizationId,
              selectedRevision: stored.selectedRevision,
              selectedLevel: stored.selectedLevel,
              issue: stored.issue,
              attempt: stored.attempt,
            }
          : edited;
        await chrome.storage.local.set({ [draftKey.current]: saved });
      }),
    );
    writes.current = write.catch(() => {});
    void write.catch(() =>
      dispatch({
        type: 'error',
        message: 'Could not save this draft locally. Keep this tab open.',
      }),
    );
  }
  function editDraft(patch: Partial<IssueDraft>) {
    const draft = { ...state.draft, ...patch };
    const draftSource =
      patch.body !== undefined
        ? 'edited'
        : state.draftSource === 'initial'
          ? 'title-edited'
          : state.draftSource;
    dispatch({ type: 'draft', draft, source: draftSource });
    persistEdit({
      draft,
      draftSource,
      repository: state.repository,
      publication: state.publication,
    });
  }
  function editRepository(repository: string) {
    if (operation.current || state.attempt || state.issue) return;
    dispatch({ type: 'repository', repository });
    persistEdit({ draft: state.draft, repository, publication: state.publication });
    try {
      const path = repositoryPath(repository);
      void rememberRepository(path).catch(() => dispatch({ type: 'error', message: 'Could not remember the repository selection.' }));
    } catch { /* An incomplete typed repository is saved only with this draft. */ }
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
      if (recording.current?.selection && ['publish', 'summary'].includes(kind)) {
        if (!state.files.length || state.preparing || !selectedRevision.current) {
          throw new Error('The selected report is still preparing or could not be prepared.');
        }
        if (!(await getSession(sessionId))) throw new Error('This recording is no longer stored in this browser.');
      }
      await task(controller.signal);
    } catch (error) {
      dispatch({
        type: 'error',
        message: controller.signal.aborted
          ? 'Cancelled. Saved drafts and published reports are kept. If GitHub received the request, use Check GitHub issue before retrying.'
          : errorMessage(error),
      });
    } finally {
      operation.current = undefined;
      dispatch({ type: 'finish' });
    }
  }
  async function publishedConfig(publication: Publication) {
    const current = (await loadSharingSettings()).cloudflare;
    if (!publication || isProoflinePublication(publication)) throw new Error('No Cloudflare deployment to manage.');
    if (current.accountId !== publication.destination.accountId)
      throw new Error(
        'Select this report’s Cloudflare account in settings to manage its deployment.',
      );
    return { ...publication.destination, apiToken: current.apiToken };
  }
  function generate() {
    return run('summary', async (signal) => {
      const generateDraft = async (base: SavedDraft) => {
        const config = await loadSharingSettings();
        const selection = recording.current?.selection;
        const organizationId = config.proofline?.aiMode === 'proofline'
          ? config.proofline.connection?.organizationId : undefined;
        if (selection && base.summaryRequestId &&
            (!organizationId || base.summaryOrganizationId !== organizationId)) {
          throw new Error('Reconnect the original Proofline workspace to resume the saved summary.');
        }
        const requestId = selection && organizationId ? base.summaryRequestId ?? crypto.randomUUID() : undefined;
        if (requestId) {
          base = checkpoint({ ...base, summaryRequestId: requestId, summaryOrganizationId: organizationId });
          await persist(base);
        }
        progress('Generating issue summary…');
        let draft: IssueDraft;
        try {
          draft = await generateConfiguredSummary(config, state.evidence, signal, requestId);
        } catch (error) {
          if (requestId && (error instanceof ProoflineAiCancelledError || error instanceof ProoflineAiFailedError)) {
            await persist(checkpoint({ ...base, summaryRequestId: undefined, summaryOrganizationId: undefined }));
          }
          throw error;
        }
        await persist(checkpoint({ ...base, draft, draftSource: 'generated', summaryRequestId: undefined, summaryOrganizationId: undefined }));
        progress('Summary ready.');
      };
      await withDraftLock(signal, async (base) => {
        if (recording.current?.selection) {
          if (base.selectedRevision && base.selectedRevision !== selectedRevision.current) {
            throw new Error('The selected draft changed in another tab. Reload before generating a summary.');
          }
          if (!(await getSession(sessionId))) throw new Error('This recording is no longer stored in this browser.');
        }
        await generateDraft(base);
      });
    });
  }
  function publish() {
    return run('publish', (signal) => withDraftLock(signal, async (base) => {
      assertCurrentPublication(base);
      if (recording.current?.selection) {
        if (base.selectedRevision && base.selectedRevision !== selectedRevision.current) {
          throw new Error('The selected draft changed in another tab. Reload the page before publishing.');
        }
        if (!(await getSession(sessionId))) throw new Error('This recording is no longer stored in this browser.');
      }
      const remember = (publication: Publication) => persist(checkpoint({ ...base, publication }));
      if (!state.files.length) throw new Error('The report is still preparing.');
      const settings = await loadSharingSettings();
      if (base.publication ? isProoflinePublication(base.publication) : settings.proofline?.publishing === 'proofline') {
        await publishProoflineReport(settings.proofline!, state.files, base.draft.title, state.level, base.publication, remember, progress, signal);
        progress('Private report published.');
        return;
      }
      const config = base.publication ? await publishedConfig(base.publication) : settings.cloudflare;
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
    }));
  }
  function checkDeployment() {
    if (state.publication && isProoflinePublication(state.publication)) return publish();
    return run('check', (signal) => withDraftLock(signal, async (base) => {
      assertCurrentPublication(base);
      const publication = base.publication;
      if (!publication || isProoflinePublication(publication)) return;
      const deployment = await waitForDeployment(
        await publishedConfig(publication), publication.deployment, progress, signal,
      );
      await persist({ ...base, publication: { ...publication, deployment } });
      progress('Report published.');
    }));
  }
  function unpublish() {
    return run('delete', (signal) => withDraftLock(signal, async (base) => {
      assertCurrentPublication(base);
      const publication = base.publication;
      if (!publication) return;
      if (isProoflinePublication(publication)) {
        const settings = await loadSharingSettings();
        if (settings.proofline?.connection?.organizationId !== publication.organizationId) throw new Error('Reconnect the original Proofline workspace to delete this report.');
        await prooflineRequest(settings.proofline, `/reports/${publication.id}`, { method: 'DELETE' });
      } else {
        await deletePublishedReport(await publishedConfig(publication), publication.deployment.id);
      }
      const retainRevision = !!(base.attempt || base.summaryRequestId);
      await persist({
        ...base,
        publication: undefined,
        selectedRevision: retainRevision ? base.selectedRevision : undefined,
        selectedLevel: retainRevision ? base.selectedLevel : undefined,
      });
      progress('Report unpublished. Local recording kept.');
    }));
  }
  const preparedSelection = !recording.current?.selection || state.files.length > 0;
  const finalBody = preparedSelection && state.publication && publicationReady(state.publication)
    ? issueBody(state.draft, publicationUrl(state.publication))
    : '';
  function submitIssue() {
    return run('github', async (signal) => {
      await writes.current;
      await navigator.locks.request(
        draftKey.current,
        { mode: 'exclusive', signal },
        async () => {
          const stored = (await chrome.storage.local.get(draftKey.current))[draftKey.current] as
            SavedDraft | undefined;
          const saved = stored ? { ...stored, repository: stored.repository || state.repository } : snapshot();
          const reconciling = !!(saved.attempt || saved.issue);
          if (!reconciling && (state.attempt || !recording.current))
            throw new Error('The saved issue attempt changed. Reload before continuing.');
          if (recording.current?.selection && !reconciling) {
            if (!state.files.length || state.preparing || !selectedRevision.current)
              throw new Error('The selected report is still preparing or could not be prepared.');
            if (stored?.selectedRevision && stored.selectedRevision !== selectedRevision.current)
              throw new Error('The selected draft changed in another tab. Reload before filing.');
            if (!(await getSession(sessionId))) throw new Error('This recording is no longer stored in this browser.');
          }
          const retainCheckpoint = (next: SavedDraft): SavedDraft => {
            if (!reconciling) return checkpoint(next);
            return next.publication || next.attempt || next.summaryRequestId
              ? next : { ...next, selectedRevision: undefined, selectedLevel: undefined };
          };
          await rememberRepository(saved.attempt?.repository ?? saved.repository);
          const result = await fileIssue({
            saved,
            scoped: !!recording.current?.selection,
            settings: await loadSharingSettings(),
            files: state.files,
            evidence: state.evidence,
            level: state.level,
            signal,
            progress,
            stage: (stage) => dispatch({ type: 'stage', stage }),
            save: (next) => persist(retainCheckpoint(next)),
          });
          dispatch({ type: 'saved', saved: retainCheckpoint(result) });
          progress(`Issue #${result.issue!.number} created.`);
          await chrome.tabs.create({ url: result.issue!.url });
        },
      );
    });
  }
  function copyIssue() {
    return run('copy', async () => {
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
    ready: preparedSelection && publicationReady(state.publication),
    levelLocked: !!(state.publication || state.attempt || savedRevision.current),
    provider: SUMMARY_PROVIDERS.find((p) => p.id === state.settings.provider)!,
    recording: recording.current,
    totalBytes: state.files.reduce(
      (sum, f) =>
        sum + (f.bytes?.byteLength ?? new TextEncoder().encode(f.text ?? '').length),
      0,
    ),
    levels: REPORT_LEVELS,
    actions: {
      editDraft,
      editRepository,
      generate,
      publish,
      checkDeployment,
      unpublish,
      submitIssue,
      copyIssue,
      changeLevel: (level: VerbosityLevel) => {
        if (recording.current && !state.publication && !state.attempt && !savedRevision.current && !operation.current)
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
