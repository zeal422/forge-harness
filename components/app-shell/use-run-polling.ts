'use client';

import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { apiFetch } from '@/lib/client/api';
import type { SessionPayload } from '@/lib/client/transcript';
import { pollingErrorPersisted, type RunUiState } from '@/lib/client/run-events';
import type { SessionDetail, SessionSummary } from '@/lib/types';

/**
 * While a run is live but no stream is attached (page reloaded mid-run),
 * poll the session detail until the run ends so counters and status converge
 * instead of freezing at "Running · turn 0".
 */
export function useRunPolling({
  activeSessionRef,
  setSession,
  setSessions,
  setUi,
}: {
  activeSessionRef: MutableRefObject<string | null>;
  setSession: (session: SessionDetail) => void;
  setSessions: (updater: (previous: SessionSummary[]) => SessionSummary[]) => void;
  setUi: (updater: (previous: RunUiState) => RunUiState) => void;
}) {
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const clearRunPolling = useCallback(() => {
    if (pollTimer.current) {
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);

  useEffect(() => clearRunPolling, [clearRunPolling]);

  const startRunPolling = useCallback(
    (id: string) => {
      clearRunPolling();
      pollTimer.current = setInterval(() => {
        void (async () => {
          try {
            const { session: detail } = await apiFetch<SessionPayload>(
              `/api/sessions/${encodeURIComponent(id)}`,
            );
            if (activeSessionRef.current !== id) return;
            setSession(detail);
            setUi((previous) => ({
              ...previous,
              todos: detail.todos,
              ...(detail.status !== 'running'
                ? {
                    messages: detail.messages,
                    run:
                      previous.run.status === 'running'
                        ? detail.status === 'error'
                          ? {
                              ...previous.run,
                              status: 'error',
                              error: 'The run ended with an error.',
                              // Judge by the pending send's optimistic
                              // index, not the last user message at polling
                              // time: steering text appended after the
                              // prompt would otherwise be mistaken for it.
                              errorPersisted: pollingErrorPersisted(
                                previous.messages,
                                detail.messages,
                                previous.run.pendingUserIndex,
                              ),
                              errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
                            }
                          : { ...previous.run, status: 'completed' }
                        : previous.run,
                    workspaceVersion: previous.workspaceVersion + 1,
                  }
                : {}),
            }));
            setSessions((previous) =>
              previous.map((item) => (item.id === id ? { ...item, ...detail } : item)),
            );
            if (detail.status !== 'running') clearRunPolling();
          } catch {
            // Transient network errors keep polling; Stop still works.
          }
        })();
      }, 2500);
    },
    [activeSessionRef, clearRunPolling, setSession, setSessions, setUi],
  );

  return { startRunPolling, clearRunPolling };
}
