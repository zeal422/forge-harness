'use client';

import {
  useCallback,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { apiFetch } from '@/lib/client/api';
import type { SessionDetail, SessionSummary } from '@/lib/types';
import { hydratePending, type SessionPayload } from '@/lib/client/transcript';
import type { RunUiState } from '@/lib/client/run-events';

/**
 * Re-syncs the transcript and list from the server after a stream ends.
 * Extracted from the run stream hook so each file stays within budget.
 */
export function useResyncAfterRun({
  activeSessionRef,
  sendSeqRef,
  runStartedRef,
  setSession,
  setSessions,
  setUi,
  startRunPolling,
}: {
  activeSessionRef: MutableRefObject<string | null>;
  /** Run generation from the stream hook; a newer send invalidates this resync. */
  sendSeqRef: MutableRefObject<number>;
  /** Whether the current stream already proved the prompt persisted. */
  runStartedRef: MutableRefObject<boolean>;
  setSession: Dispatch<SetStateAction<SessionDetail | null>>;
  setSessions: (updater: (previous: SessionSummary[]) => SessionSummary[]) => void;
  setUi: Dispatch<SetStateAction<RunUiState>>;
  startRunPolling: (id: string) => void;
}) {
  // Every resync bumps this; only the newest resync may apply its result,
  // so a slow earlier resync cannot overwrite a newer run's state.
  const resyncSeqRef = useRef(0);
  return useCallback(
    async (id: string) => {
      const resyncSeq = ++resyncSeqRef.current;
      const runGeneration = sendSeqRef.current;
      setUi((previous) => ({
        ...previous,
        streamingId: null,
        workspaceVersion: previous.workspaceVersion + 1,
      }));
      try {
        const [detail, list] = await Promise.all([
          apiFetch<SessionPayload>(`/api/sessions/${encodeURIComponent(id)}`),
          apiFetch<{ sessions: SessionSummary[] }>('/api/sessions'),
        ]);
        if (
          activeSessionRef.current !== id ||
          resyncSeqRef.current !== resyncSeq ||
          sendSeqRef.current !== runGeneration
        ) {
          // The user switched sessions, a newer resync superseded this
          // one, or a newer run started while it was in flight; applying
          // it would overwrite the newer state.
          return detail.session.messages.length;
        }
        setSessions(() => list.sessions);
        setSession(detail.session);
        // The run may still be waiting on an approval server-side (stream
        // ended without run_completed): rehydrate from the registry when the
        // server reports it, and never clear blindly when the field is absent.
        setUi((previous) => {
          if (previous.run.status !== 'running') {
            return {
              ...previous,
              messages: detail.session.messages,
              todos: detail.session.todos,
              ...(detail.pending ? hydratePending(detail.pending) : {}),
            };
          }
          if (detail.session.status === 'error') {
            return {
              ...previous,
              messages: detail.session.messages,
              todos: detail.session.todos,
              run: {
                ...previous.run,
                status: 'error',
                error: 'The run ended with an error.',
                errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
              },
            };
          }
          if (detail.session.status !== 'running') {
            return {
              ...previous,
              messages: detail.session.messages,
              todos: detail.session.todos,
              run: { ...previous.run, status: 'completed' },
            };
          }
          // The run is still going server-side (e.g. steering raced the end);
          // keep polling instead of freezing the UI.
          startRunPolling(id);
          return previous;
        });
        return detail.session.messages.length;
      } catch {
        if (
          activeSessionRef.current !== id ||
          resyncSeqRef.current !== resyncSeq ||
          sendSeqRef.current !== runGeneration
        ) {
          return null;
        }
        setUi((previous) =>
          previous.run.status === 'running'
            ? {
                ...previous,
                run: {
                  ...previous.run,
                  status: 'error',
                  error: 'Lost the run stream.',
                  // Publish the verdict now: no later transition may come
                  // (steering-catch resyncs have no finally verdict), and
                  // an unset verdict leaves draft restore waiting forever
                  // on an unchanged message count. A stream finally that
                  // runs later overwrites this with its own proof.
                  errorPersisted: runStartedRef.current,
                  errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
                },
              }
            : previous,
        );
        return null;
      }
    },
    [activeSessionRef, runStartedRef, sendSeqRef, setSession, setSessions, setUi, startRunPolling],
  );
}
