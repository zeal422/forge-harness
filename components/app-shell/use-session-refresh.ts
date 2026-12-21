'use client';

import {
  useCallback,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { apiFetch } from '@/lib/client/api';
import type { PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';
import { IDLE_RUN } from '@/lib/client/types';
import type { RunUiState } from '@/lib/client/run-events';
import type { SessionPayload } from '@/lib/client/transcript';
import { withActiveListMode } from './session-mode-reconcile';

/**
 * Post-change refresh actions: rewind, approvals, questions, and the
 * settings-changed reload. Split out of the session lifecycle hook so
 * each file stays within budget.
 */
export function useSessionRefresh({
  sessionId,
  running,
  runningRef,
  runGenerationRef,
  contentRevisionRef,
  pendingRewindRefreshRef,
  loadSession,
  switchingToRef,
  loadGeneration: loadGenerationRef,
  deletedIdsRef,
  activeSessionRef,
  setSession,
  setSessions,
  setUi,
  setProviderId,
  setModel,
  reconcileServerSession,
  reconcileServerSessions,
  getModeVersion,
  snapshotModeVersions,
  snapshotSessionIds,
  showToast,
  clearStreamIntake,
  pendingRevisionRef,
}: {
  sessionId: string | null;
  running: boolean;
  runningRef: MutableRefObject<boolean>;
  runGenerationRef: MutableRefObject<number>;
  contentRevisionRef: MutableRefObject<number>;
  pendingRewindRefreshRef: MutableRefObject<string | null>;
  loadSession: (id: string) => Promise<void>;
  switchingToRef: MutableRefObject<string | null>;
  loadGeneration: MutableRefObject<number>;
  deletedIdsRef: MutableRefObject<Set<string>>;
  activeSessionRef: MutableRefObject<string | null>;
  setSession: Dispatch<SetStateAction<SessionDetail | null>>;
  setSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  setUi: Dispatch<SetStateAction<RunUiState>>;
  setProviderId: Dispatch<SetStateAction<string>>;
  setModel: Dispatch<SetStateAction<string>>;
  reconcileServerSession: (
    sessionId: string,
    serverSession: SessionDetail,
    capturedVersion: number,
  ) => { session: SessionDetail; applied: boolean; presentedMode: PermissionMode };
  reconcileServerSessions: (
    serverSessions: SessionSummary[],
    capturedVersions: ReadonlyMap<string, number>,
    options?: {
      currentSessions?: SessionSummary[];
      activeSessionId?: string | null;
      currentDetail?: SessionDetail | null;
      initialIds?: ReadonlySet<string>;
    },
  ) => SessionSummary[];
  getModeVersion: (sessionId: string) => number;
  snapshotModeVersions: () => Map<string, number>;
  snapshotSessionIds: () => Set<string>;
  showToast: (message: string) => void;
  clearStreamIntake: () => void;
  pendingRevisionRef: MutableRefObject<number>;
}) {
  const rewind = useCallback(
    async (messageId: string, rewindMode: 'code' | 'conversation' | 'both') => {
      if (!sessionId) return;
      if (running) {
        showToast('Stop the running agent before rewinding.');
        return;
      }
      const rewindSessionId = sessionId;
      const capturedVersion = getModeVersion(rewindSessionId);
      const loadGenerationAtStart = loadGenerationRef.current;
      const runGenerationAtStart = runGenerationRef.current;
      const myRewindSeq = ++rewindSeqRef.current;
      try {
        const result = await apiFetch<{
          ok: boolean;
          restoredFiles: number;
          removedFiles: number;
          removedMessages: number;
          skippedPaths: string[];
          session: SessionDetail;
        }>(`/api/sessions/${encodeURIComponent(rewindSessionId)}/rewind`, {
          method: 'POST',
          body: JSON.stringify({ messageId, mode: rewindMode }),
        });
        // A switch, load, or run started meanwhile: the snapshot is stale
        // for whatever is on screen now. The toast below still fires.
        if (rewindSeqRef.current !== myRewindSeq) return;
        const stale =
          activeSessionRef.current !== rewindSessionId ||
          loadGenerationRef.current !== loadGenerationAtStart ||
          runGenerationRef.current !== runGenerationAtStart ||
          // A switch to another session is loading: applying now would
          // bump the content revision and cancel that user-confirmed
          // switch when its load lands. Defer instead (below).
          (switchingToRef.current !== null && switchingToRef.current !== rewindSessionId) ||
          runningRef.current;
        if (!stale) {
          clearStreamIntake();
          pendingRevisionRef.current += 1;
          contentRevisionRef.current += 1;
          const { session: displayed } = reconcileServerSession(
            rewindSessionId,
            result.session,
            capturedVersion,
          );
          setSession(displayed);
          setUi((previous) => ({
            ...previous,
            messages: displayed.messages,
            todos: displayed.todos,
            streamingId: null,
            run: IDLE_RUN,
            approvals: {},
            questions: {},
            subagentLogs: {},
            setupLogs: [],
            workspaceVersion: previous.workspaceVersion + 1,
          }));
        } else if (activeSessionRef.current === rewindSessionId && !runningRef.current) {
          if (switchingToRef.current && switchingToRef.current !== rewindSessionId) {
            // A switch is loading: defer until it resolves. The load
            // failure path in session actions re-triggers this refresh
            // if the switch does not commit; a commit clears it.
            pendingRewindRefreshRef.current = rewindSessionId;
          } else {
            // Invalidated by a newer load/run, but the rewound session
            // still owns the screen: pull its post-rewind detail through
            // the guarded load path instead of applying this snapshot.
            void loadSession(rewindSessionId).catch(() => undefined);
          }
        }
        const parts: string[] = [];
        if (result.restoredFiles || result.removedFiles) {
          parts.push(
            `${result.restoredFiles} file${result.restoredFiles === 1 ? '' : 's'} restored${
              result.removedFiles ? `, ${result.removedFiles} removed` : ''
            }`,
          );
        }
        if (result.removedMessages) {
          parts.push(
            `${result.removedMessages} message${result.removedMessages === 1 ? '' : 's'} removed`,
          );
        }
        if (result.skippedPaths.length) {
          parts.push(`${result.skippedPaths.length} file(s) too large to restore`);
        }
        showToast(parts.length ? `Rewound: ${parts.join(', ')}` : 'Rewound. Nothing to change.');
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Rewind failed.');
      }
    },
    [
      activeSessionRef,
      clearStreamIntake,
      getModeVersion,
      pendingRevisionRef,
      reconcileServerSession,
      contentRevisionRef,
      loadGenerationRef,
      loadSession,
      runGenerationRef,
      running,
      runningRef,
      sessionId,
      pendingRewindRefreshRef,
      switchingToRef,
      setSession,
      setUi,
      showToast,
    ],
  );

  const clearMatchingPending = useCallback(
    (
      kind: 'approvals' | 'questions',
      requestSessionId: string,
      requestToolCallInstanceId: string,
      requestInteractionId: string,
    ) => {
      if (activeSessionRef.current === requestSessionId) pendingRevisionRef.current += 1;
      // Only the originating session's matching card clears: a late
      // response after a switch or a newer same-session interaction
      // reusing the callId must leave the current card alone.
      setUi((previous) => {
        if (activeSessionRef.current !== requestSessionId) return previous;
        if (previous[kind][requestToolCallInstanceId]?.interactionId !== requestInteractionId) {
          return previous;
        }
        const next = { ...previous[kind] };
        delete next[requestToolCallInstanceId];
        return kind === 'approvals'
          ? { ...previous, approvals: next as RunUiState['approvals'] }
          : { ...previous, questions: next as RunUiState['questions'] };
      });
    },
    [activeSessionRef, pendingRevisionRef, setUi],
  );

  const approve = useCallback(
    async (
      callId: string,
      decision: 'allow' | 'deny',
      always = false,
      comment?: string,
      interactionId?: string,
      toolCallInstanceId?: string,
    ) => {
      const requestSessionId = sessionId;
      const requestInteractionId = interactionId;
      const requestToolCallInstanceId = toolCallInstanceId;
      if (!requestSessionId || !callId || !requestInteractionId || !requestToolCallInstanceId) {
        showToast('This approval is missing its session information. Reopen the session to retry.');
        return;
      }
      try {
        const body = (await apiFetch('/api/approvals', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: requestSessionId,
            callId,
            interactionId: requestInteractionId,
            decision,
            always,
            ...(comment ? { comment } : {}),
          }),
        })) as { ok?: unknown; ruleSaved?: unknown; savedRule?: unknown } | null;
        const valid =
          body !== null &&
          typeof body === 'object' &&
          !Array.isArray(body) &&
          body.ok === true &&
          typeof body.ruleSaved === 'boolean' &&
          (typeof body.savedRule === 'string' || body.savedRule === null);
        if (!valid) {
          showToast('The approval response was malformed; the approval card is unchanged.');
          return;
        }
        clearMatchingPending(
          'approvals',
          requestSessionId,
          requestToolCallInstanceId,
          requestInteractionId,
        );
        if (always && decision === 'allow') {
          if (body.ruleSaved === true && typeof body.savedRule === 'string') {
            showToast(`Rule saved: ${body.savedRule}`);
          } else if (body.ruleSaved === true) {
            showToast('Rule saved.');
          } else {
            showToast('Approval allowed, but the always-allow rule could not be saved.');
          }
        }
      } catch (error) {
        const failure = error as Error & { status?: number; code?: string };
        if (failure.status === 404 && failure.code === 'interaction-not-found') {
          clearMatchingPending(
            'approvals',
            requestSessionId,
            requestToolCallInstanceId,
            requestInteractionId,
          );
        }
        showToast(error instanceof Error ? error.message : 'Failed to submit approval.');
      }
    },
    [clearMatchingPending, sessionId, showToast],
  );

  const answer = useCallback(
    async (
      callId: string,
      text: string,
      optionId?: string,
      interactionId?: string,
      toolCallInstanceId?: string,
    ) => {
      const requestSessionId = sessionId;
      const requestInteractionId = interactionId;
      const requestToolCallInstanceId = toolCallInstanceId;
      if (!requestSessionId || !callId || !requestInteractionId || !requestToolCallInstanceId) {
        showToast('This question is missing its session information. Reopen the session to retry.');
        return;
      }
      try {
        const body = (await apiFetch('/api/questions', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: requestSessionId,
            callId,
            interactionId: requestInteractionId,
            answer: text,
            ...(optionId ? { optionId } : {}),
          }),
        })) as { ok?: unknown } | null;
        if (body === null || typeof body !== 'object' || Array.isArray(body) || body.ok !== true) {
          showToast('The answer response was malformed; the question card is unchanged.');
          return;
        }
        clearMatchingPending(
          'questions',
          requestSessionId,
          requestToolCallInstanceId,
          requestInteractionId,
        );
      } catch (error) {
        const failure = error as Error & { status?: number; code?: string };
        if (failure.status === 404 && failure.code === 'interaction-not-found') {
          clearMatchingPending(
            'questions',
            requestSessionId,
            requestToolCallInstanceId,
            requestInteractionId,
          );
        }
        showToast(error instanceof Error ? error.message : 'Failed to submit answer.');
      }
    },
    [clearMatchingPending, sessionId, showToast],
  );

  // Overlapping refreshes (save then reload) must apply newest-first only:
  // an older response finishing last must not overwrite the newer one.
  const refreshSeqRef = useRef(0);
  const rewindSeqRef = useRef(0);
  const handleSessionChanged = useCallback(async () => {
    if (!sessionId) return;
    const changedId = sessionId;
    if (runningRef.current) {
      showToast('Wait for the run to finish before changing session settings.');
      return;
    }
    // Sequence advances only after entry ownership passes: a stale
    // callback captured from a previous visit must not invalidate the
    // refresh now legitimately running for the visible session.
    if (activeSessionRef.current !== changedId) return;
    if (switchingToRef.current && switchingToRef.current !== changedId) return;
    const capturedVersions = snapshotModeVersions();
    const initialIds = snapshotSessionIds();
    const capturedVersion = getModeVersion(changedId);
    const refreshGeneration = loadGenerationRef.current;
    const myRefreshSeq = ++refreshSeqRef.current;
    const runGenerationAtStart = runGenerationRef.current;
    const contentRevisionAtStart = contentRevisionRef.current;
    try {
      const [detail, list] = await Promise.all([
        apiFetch<SessionPayload>(`/api/sessions/${changedId}`),
        apiFetch<{ sessions: SessionSummary[] }>('/api/sessions'),
      ]);
      // A RunPanel save from the previous session resolving after a switch
      // must not overwrite the session now on screen. The generation check
      // also rejects an abandoned visit to this same session (A -> B -> A
      // restores the id while a newer load owns the generation).
      if (activeSessionRef.current !== changedId) return;
      if (loadGenerationRef.current !== refreshGeneration) return;
      // A run that started after this callback was captured, or a switch
      // to another session now loading, must not be overwritten by this
      // refresh's transcript snapshot.
      if (runningRef.current) return;
      if (runGenerationRef.current !== runGenerationAtStart) return;
      if (contentRevisionRef.current !== contentRevisionAtStart) return;
      if (refreshSeqRef.current !== myRefreshSeq) return;
      if (switchingToRef.current && switchingToRef.current !== changedId) return;
      // Invalidate any detail load started before this refresh applied:
      // its older snapshot must not overwrite the newer settings state.
      loadGenerationRef.current += 1;
      const { session: displayed } = reconcileServerSession(
        changedId,
        detail.session,
        capturedVersion,
      );
      const reconciled = reconcileServerSessions(list.sessions, capturedVersions, {
        initialIds,
        currentDetail: displayed,
      }).filter((item) => !deletedIdsRef.current.has(item.id));
      // Same commit as resync: a newer list response winning the shared
      // mode state must be the mode the detail shows.
      setSession(withActiveListMode(displayed, reconciled));
      setSessions(reconciled);
      setProviderId(displayed.providerId);
      setModel(displayed.model);
      setUi((previous) => ({
        ...previous,
        messages: displayed.messages,
        todos: displayed.todos,
      }));
    } catch (error) {
      if (
        activeSessionRef.current === changedId &&
        loadGenerationRef.current === refreshGeneration &&
        refreshSeqRef.current === myRefreshSeq
      ) {
        showToast(error instanceof Error ? error.message : 'Failed to reload the session.');
      }
    }
  }, [
    activeSessionRef,
    contentRevisionRef,
    deletedIdsRef,
    loadGenerationRef,
    runGenerationRef,
    runningRef,
    sessionId,
    switchingToRef,
    reconcileServerSession,
    reconcileServerSessions,
    getModeVersion,
    snapshotModeVersions,
    snapshotSessionIds,
    setModel,
    setProviderId,
    setSession,
    setSessions,
    setUi,
    showToast,
  ]);

  return { rewind, approve, answer, handleSessionChanged };
}
