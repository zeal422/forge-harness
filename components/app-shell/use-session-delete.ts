'use client';

import {
  useCallback,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { apiFetch } from '@/lib/client/api';
import { sessionDeleteFailureMessage } from '@/lib/client/workspace-delete';
import type { SessionDetail, SessionSummary } from '@/lib/types';
import { INITIAL_RUN_UI, type RunUiState } from '@/lib/client/run-events';

export interface SessionDeleteDeps {
  running: boolean;
  creatingRef: MutableRefObject<boolean>;
  deletedIdsRef: MutableRefObject<Set<string>>;
  sessionsRef: MutableRefObject<SessionSummary[]>;
  failedSessionIdRef: MutableRefObject<string | null>;
  switchingToRef: MutableRefObject<string | null>;
  activeSessionRef: MutableRefObject<string | null>;
  clearSwitching: () => void;
  loadSession: (id: string) => Promise<void>;
  setSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  setSessionId: Dispatch<SetStateAction<string | null>>;
  setSession: Dispatch<SetStateAction<SessionDetail | null>>;
  setSessionLoadError: Dispatch<SetStateAction<string | null>>;
  setFailedSessionId: Dispatch<SetStateAction<string | null>>;
  setUi: Dispatch<SetStateAction<RunUiState>>;
  showToast: (message: string) => void;
  deletingRef: MutableRefObject<boolean>;
  /** Ids with a DELETE in flight, marked synchronously before the await
   * so delayed sends for the session can refuse before it completes. */
  deletingIdsRef: MutableRefObject<Set<string>>;
  resetNoSessionComposer: () => void;
}

/**
 * Confirmed server delete: tombstones the id, purges local state, and
 * loads a replacement session when the deleted one was active.
 */
export function useSessionDelete({
  running,
  creatingRef,
  deletedIdsRef,
  sessionsRef,
  failedSessionIdRef,
  switchingToRef,
  activeSessionRef,
  clearSwitching,
  loadSession,
  setSessions,
  setSessionId,
  setSession,
  setSessionLoadError,
  setFailedSessionId,
  setUi,
  showToast,
  deletingRef,
  deletingIdsRef,
  resetNoSessionComposer,
}: SessionDeleteDeps) {
  const [deleteInFlight, setDeleteInFlight] = useState(false);
  // True only on confirmed server delete; callers purge local state then.
  const deleteSession = useCallback(
    async (id: string): Promise<boolean> => {
      if (deletingRef.current) return false;
      if (creatingRef.current) {
        showToast('Still creating the new session.');
        return false;
      }
      if (running) {
        showToast('Stop the current run before deleting sessions.');
        return false;
      }
      deletingRef.current = true;
      deletingIdsRef.current.add(id);
      setDeleteInFlight(true);
      let serverDeleted = false;
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
        serverDeleted = true;
        // Tombstone: in-flight loads for this id must not resurrect it.
        deletedIdsRef.current.add(id);
        if (switchingToRef.current === id) clearSwitching();
        if (failedSessionIdRef.current === id) {
          setSessionLoadError(null);
          setFailedSessionId(null);
        }
        const remaining = sessionsRef.current.filter(
          (item) => item.id !== id && !deletedIdsRef.current.has(item.id),
        );
        setSessions((previous) => previous.filter((item) => item.id !== id));
        if (activeSessionRef.current === id) {
          setSessionId(null);
          activeSessionRef.current = null;
          setSession(null);
          setUi(INITIAL_RUN_UI);
          if (remaining[0]) {
            // Replacement load supersedes any pending switch: clear its token first.
            clearSwitching();
            setSessionId(remaining[0].id);
            try {
              await loadSession(remaining[0].id);
            } catch (loadError) {
              showToast(
                loadError instanceof Error
                  ? loadError.message
                  : 'Failed to load the replacement session.',
              );
              // The replacement never landed, so no session is active:
              // restore saved defaults like the no-replacement branch.
              resetNoSessionComposer();
            }
          } else {
            // No session left: the no-session composer must not keep the
            // deleted session's provider/model/mode; restore saved defaults.
            resetNoSessionComposer();
          }
        }
      } catch (error) {
        showToast(sessionDeleteFailureMessage(error));
        return serverDeleted;
      } finally {
        deletingIdsRef.current.delete(id);
        deletingRef.current = false;
        setDeleteInFlight(false);
      }
      return true;
    },
    [
      activeSessionRef,
      clearSwitching,
      deletingRef,
      deletingIdsRef,
      creatingRef,
      deletedIdsRef,
      failedSessionIdRef,
      loadSession,
      resetNoSessionComposer,
      running,
      sessionsRef,
      setFailedSessionId,
      setSession,
      setSessionId,
      setSessionLoadError,
      setSessions,
      setUi,
      showToast,
      switchingToRef,
    ],
  );

  return { deleteSession, deleteInFlight };
}
