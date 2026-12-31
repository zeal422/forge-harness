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
  switchingRefs: {
    switchingToRef: MutableRefObject<string | null>;
    loadGenerationRef: MutableRefObject<number>;
    deletingIdsRef: MutableRefObject<Set<string>>;
  };
  sessionId: string | null;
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
  resetNoSessionComposer: () => void;
}

/**
 * Confirmed server delete: tombstones the id, purges local state, and
 * loads a replacement session when the deleted one was selected. Also
 * provides the shared post-removal replacement used by project purge.
 */
export function useSessionDelete({
  running,
  creatingRef,
  deletedIdsRef,
  sessionsRef,
  failedSessionIdRef,
  switchingRefs,
  sessionId,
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
  resetNoSessionComposer,
}: SessionDeleteDeps) {
  const { switchingToRef, loadGenerationRef, deletingIdsRef } = switchingRefs;
  const [deleteInFlight, setDeleteInFlight] = useState(false);
  // Shared post-removal branch: drop the removed rows locally and, when
  // the selected session was among them, load the first remaining
  // session or reset to saved defaults. Callers tombstone ids first.
  // Selection ownership: a committed active ref wins; with none, the
  // latest failed-load identity wins over a retained sessionId, unless
  // a switch is in flight (that target is preserved untouched).
  const replaceAfterRemoval = useCallback(
    async (removedIds: ReadonlySet<string>) => {
      // Capture before cleanup clears it: a failed-load session can be
      // the selection (via failedSessionId) with no committed ref and
      // no sessionId state, e.g. a switch target that just failed.
      const failedId = failedSessionIdRef.current;
      if (switchingToRef.current && removedIds.has(switchingToRef.current)) clearSwitching();
      if (failedSessionIdRef.current && removedIds.has(failedSessionIdRef.current)) {
        setSessionLoadError(null);
        setFailedSessionId(null);
      }
      const remaining = sessionsRef.current.filter(
        (item) => !deletedIdsRef.current.has(item.id) && !removedIds.has(item.id),
      );
      setSessions((previous) => previous.filter((item) => !removedIds.has(item.id)));
      const committedId = activeSessionRef.current;
      const selectedId = committedId ?? (switchingToRef.current ? null : (failedId ?? sessionId));
      if (!selectedId || !removedIds.has(selectedId)) {
        // The removed session can still own the composer scope (a
        // retained failed-load id, or during a pending switch): clear
        // the scope without cancelling that pending load.
        if (!committedId && sessionId && removedIds.has(sessionId)) {
          setSessionId(null);
        }
        return;
      }
      setSessionId(null);
      activeSessionRef.current = null;
      setSession(null);
      setUi(INITIAL_RUN_UI);
      // A surviving pending switch owns the next selection: leave its
      // load (and composer outcome) to commit on its own.
      const pendingTarget = switchingToRef.current;
      if (pendingTarget && remaining.some((item) => item.id === pendingTarget)) {
        // The pending load owns the outcome (it overwrites these on
        // commit); resetting now covers its failure path, where the
        // deleted session's settings must not leak into the composer.
        resetNoSessionComposer();
        return;
      }
      if (remaining[0]) {
        // Replacement load supersedes any pending switch: clear its token first.
        clearSwitching();
        const replacement = remaining[0];
        setSessionId(replacement.id);
        const promise = loadSession(replacement.id);
        // loadSession bumps the generation synchronously before its
        // first await, so this captures exactly our load's generation:
        // a different generation, or a different committed session,
        // means the user has since moved on and the failure is moot.
        const generation = loadGenerationRef.current;
        try {
          await promise;
        } catch (loadError) {
          if (loadGenerationRef.current !== generation) return;
          if (activeSessionRef.current && activeSessionRef.current !== replacement.id) return;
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
    },
    [
      activeSessionRef,
      clearSwitching,
      deletedIdsRef,
      failedSessionIdRef,
      loadGenerationRef,
      loadSession,
      resetNoSessionComposer,
      sessionId,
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
        await replaceAfterRemoval(new Set([id]));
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
      deletingRef,
      deletingIdsRef,
      creatingRef,
      deletedIdsRef,
      replaceAfterRemoval,
      running,
      showToast,
    ],
  );

  return { deleteSession, deleteInFlight, replaceAfterRemoval };
}
