'use client';

import {
  useCallback,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { apiFetch } from '@/lib/client/api';
import type { ChatMessage, PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';
import { hydratePending, type SessionPayload } from '@/lib/client/transcript';
import {
  promptImageData,
  promptPersistedInSettled,
  type RunUiState,
} from '@/lib/client/run-events';
import { withActiveListMode } from './session-mode-reconcile';

/**
 * Re-syncs the transcript and list from the server after a stream ends.
 * Extracted from the run stream hook so each file stays within budget.
 */
export function useResyncAfterRun({
  activeSessionRef,
  sendSeqRef,
  runStartedFor,
  setSession,
  setSessions,
  setUi,
  startRunPolling,
  deletedIdsRef,
  clearStreamIntake,
  pendingRevisionRef,
  reconcileServerSession,
  reconcileServerSessions,
  getModeVersion,
  snapshotModeVersions,
  snapshotSessionIds,
}: {
  activeSessionRef: MutableRefObject<string | null>;
  /** Run generation from the stream hook; a newer send invalidates this resync. */
  sendSeqRef: MutableRefObject<number>;
  /** Whether a stream already proved this session's prompt persisted. */
  runStartedFor: (sessionId: string) => boolean;
  setSession: Dispatch<SetStateAction<SessionDetail | null>>;
  setSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  setUi: Dispatch<SetStateAction<RunUiState>>;
  startRunPolling: (id: string) => void;
  clearStreamIntake?: () => void;
  pendingRevisionRef?: MutableRefObject<number>;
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
  /** Tombstoned ids a stale list response must never reinsert. */
  deletedIdsRef?: MutableRefObject<Set<string>>;
}) {
  // Every resync bumps this; only the newest resync may apply its result,
  // so a slow earlier resync cannot overwrite a newer run's state.
  const resyncSeqRef = useRef(0);
  return useCallback(
    // generationAtStart defaults to the run generation at call time; stream
    // callers pass the generation captured when their send began, so a
    // takeover or newer send in between invalidates this snapshot.
    async (
      id: string,
      runGeneration = sendSeqRef.current,
      apply = true,
    ): Promise<{ messages: ChatMessage[]; status: string } | null> => {
      // Ownership first: a stale finalizer, a read-only caller (failed
      // steer), or a switched-away session must not bump the resync
      // sequence or clear streamingId. It may still fetch read-only so a
      // foreign verdict can count the result.
      if (!apply || runGeneration !== sendSeqRef.current || activeSessionRef.current !== id) {
        try {
          const detail = await apiFetch<SessionPayload>(`/api/sessions/${encodeURIComponent(id)}`);
          return { messages: detail.session.messages, status: detail.session.status };
        } catch {
          return null;
        }
      }
      const resyncSeq = ++resyncSeqRef.current;
      const capturedVersion = getModeVersion(id);
      const capturedVersions = snapshotModeVersions();
      const initialIds = snapshotSessionIds();
      setUi((previous) => ({
        ...previous,
        streamingId: null,
        workspaceVersion: previous.workspaceVersion + 1,
      }));
      try {
        // The detail is load-bearing (verdict evidence); a list failure
        // must not discard it and resurrect an already-stored prompt.
        const [detailResult, listResult] = await Promise.allSettled([
          apiFetch<SessionPayload>(`/api/sessions/${encodeURIComponent(id)}`),
          apiFetch<{ sessions: SessionSummary[] }>('/api/sessions'),
        ]);
        if (detailResult.status === 'rejected') throw detailResult.reason;
        const detail = detailResult.value;
        const list = listResult.status === 'fulfilled' ? listResult.value : null;
        if (
          activeSessionRef.current !== id ||
          resyncSeqRef.current !== resyncSeq ||
          sendSeqRef.current !== runGeneration
        ) {
          // The user switched sessions, a newer resync superseded this
          // one, or a newer run started while it was in flight; applying
          // it would overwrite the newer state.
          return { messages: detail.session.messages, status: detail.session.status };
        }
        let { session: displayedSession } = reconcileServerSession(
          id,
          detail.session,
          capturedVersion,
        );
        if (list) {
          // Compute before setSessions: reconciliation may commit the
          // visible mode, and state updates must not run inside an updater
          // (pure updaters may be discarded or double-invoked). The active
          // detail just applied is the freshness source for its list entry,
          // so an older list snapshot cannot supply summary fields over it.
          const reconciled = reconcileServerSessions(list.sessions, capturedVersions, {
            initialIds,
            activeSessionId: id,
            currentDetail: displayedSession,
          }).filter((item) => !deletedIdsRef?.current.has(item.id));
          // A newer list response may have won the shared mode state;
          // the detail shows that winning mode, not its older snapshot.
          displayedSession = withActiveListMode(displayedSession, reconciled);
          setSessions(reconciled);
        }
        clearStreamIntake?.();
        if (pendingRevisionRef) pendingRevisionRef.current += 1;
        setSession(displayedSession);
        // The run may still be waiting on an approval server-side (stream
        // ended without run_completed): rehydrate from the registry when the
        // server reports it, and never clear blindly when the field is absent.
        setUi((previous) => {
          if (displayedSession.status === 'running') {
            // The server run is alive: a UI flipped to error by the lost
            // stream rejoins it (deferred verdict stays armed for
            // polling/watch settlement) instead of staying failed. The
            // claim can precede the prompt append, so a still-local
            // optimistic prompt the snapshot lacks stays in place at its
            // index instead of desynchronizing pendingUserIndex.
            const pendingIndex = previous.run.pendingUserIndex;
            const pendingMessage =
              pendingIndex != null ? previous.messages[pendingIndex] : undefined;
            const preserveOptimistic =
              pendingIndex != null &&
              pendingMessage?.role === 'user' &&
              pendingMessage.id.startsWith('local-') &&
              !promptPersistedInSettled({
                settledMessages: displayedSession.messages,
                content: pendingMessage.content,
                imageData: promptImageData(pendingMessage),
                baseCount: pendingIndex,
                priorOccurrences: previous.run.pendingPriorOccurrences,
                anchorId: previous.run.pendingAnchorId,
                priorEvidenceIds: previous.run.pendingPriorEvidenceIds,
                priorServerOccurrences: previous.run.pendingPriorServerOccurrences,
                priorLocalPrompts: previous.run.pendingPriorLocalPrompts,
              });
            const messages = preserveOptimistic
              ? [
                  ...displayedSession.messages.slice(0, pendingIndex),
                  pendingMessage,
                  ...displayedSession.messages.slice(pendingIndex),
                ]
              : displayedSession.messages;
            return {
              ...previous,
              messages,
              todos: displayedSession.todos,
              ...(detail.pending ? hydratePending(detail.pending) : {}),
              run:
                previous.run.status === 'running' || previous.run.errorDefinitive
                  ? previous.run
                  : { ...previous.run, status: 'running', error: undefined, awaitingVerdict: true },
            };
          }
          if (previous.run.status !== 'running') {
            // A terminal snapshot also settles a UI left in error by the
            // lost stream: converged transcript, cleared dismissal state.
            // An ambiguous error (transport failure before any response,
            // lost stream) keeps its reason unless this snapshot proves
            // the prompt persisted; only proven persistence completes.
            const settleErrorUi = previous.run.status === 'error';
            const pendingIndex = previous.run.pendingUserIndex;
            const prompt = pendingIndex != null ? previous.messages[pendingIndex] : undefined;
            const promptMessage =
              prompt?.role === 'user'
                ? prompt
                : previous.messages.filter((m) => m.role === 'user').at(-1);
            const reflected = promptMessage
              ? promptPersistedInSettled({
                  settledMessages: displayedSession.messages,
                  content: promptMessage.content,
                  imageData: promptImageData(promptMessage),
                  baseCount: pendingIndex ?? 0,
                  priorOccurrences: previous.run.pendingPriorOccurrences,
                  anchorId: previous.run.pendingAnchorId,
                  priorEvidenceIds: previous.run.pendingPriorEvidenceIds,
                  priorServerOccurrences: previous.run.pendingPriorServerOccurrences,
                  priorLocalPrompts: previous.run.pendingPriorLocalPrompts,
                })
              : false;
            return {
              ...previous,
              messages: displayedSession.messages,
              todos: displayedSession.todos,
              ...(detail.pending ? hydratePending(detail.pending) : {}),
              ...(settleErrorUi && !previous.run.errorDefinitive
                ? {
                    run:
                      displayedSession.status === 'error' || !reflected
                        ? {
                            ...previous.run,
                            status: 'error',
                            error: previous.run.error ?? 'The run ended with an error.',
                            errorPersisted: reflected,
                            pendingUserIndex: null,
                            awaitingVerdict: false,
                          }
                        : {
                            ...previous.run,
                            status: 'completed',
                            error: undefined,
                            pendingUserIndex: null,
                            awaitingVerdict: false,
                          },
                  }
                : {}),
            };
          }
          if (displayedSession.status === 'error') {
            return {
              ...previous,
              messages: displayedSession.messages,
              todos: displayedSession.todos,
              run: {
                ...previous.run,
                status: 'error',
                error: previous.run.error ?? 'The run ended with an error.',
                errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
                pendingUserIndex: null,
                awaitingVerdict: false,
              },
            };
          }
          return {
            ...previous,
            messages: displayedSession.messages,
            todos: displayedSession.todos,
            run: {
              ...previous.run,
              status: 'completed',
              error: undefined,
              pendingUserIndex: null,
              awaitingVerdict: false,
            },
          };
        });
        // Polling starts outside the updater: timer side effects must not
        // run during state evaluation (double-invoked or discarded).
        if (displayedSession.status === 'running') startRunPolling(id);
        return { messages: displayedSession.messages, status: displayedSession.status };
      } catch {
        if (
          activeSessionRef.current !== id ||
          resyncSeqRef.current !== resyncSeq ||
          sendSeqRef.current !== runGeneration
        ) {
          return null;
        }
        // Capture proof now: the updater runs later and may double-invoke
        // after the settling finalizer consumed its proof entry.
        const persistedProof = runStartedFor(id);
        // Without proof the server run may still be alive (early stream
        // loss): stay silent and let polling settle the verdict instead
        // of flipping to error and restoring a draft the run will persist.
        if (!persistedProof) return null;
        setUi((previous) =>
          previous.run.status === 'running'
            ? {
                ...previous,
                run: {
                  ...previous.run,
                  status: 'error',
                  error: 'Lost the run stream.',
                  errorPersisted: true,
                  errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
                  awaitingVerdict: true,
                },
              }
            : previous,
        );
        // Prompt proof is not run settlement: the server run may still
        // be executing, so keep observing instead of freezing at error.
        startRunPolling(id);
        return null;
      }
    },
    [
      activeSessionRef,
      clearStreamIntake,
      getModeVersion,
      pendingRevisionRef,
      reconcileServerSession,
      reconcileServerSessions,
      snapshotModeVersions,
      snapshotSessionIds,
      deletedIdsRef,
      runStartedFor,
      sendSeqRef,
      setSession,
      setSessions,
      setUi,
      startRunPolling,
    ],
  );
}
