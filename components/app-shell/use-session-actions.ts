'use client';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { apiFetch } from '@/lib/client/api';
import type { PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';
import { IDLE_RUN } from '@/lib/client/types';
import { INITIAL_RUN_UI, type RunUiState } from '@/lib/client/run-events';
import { useSessionRefresh } from './use-session-refresh';
import { hydratePending, type SessionPayload } from '@/lib/client/transcript';
export interface SessionActionDeps {
  sessionId: string | null;
  sessions: SessionSummary[];
  running: boolean;
  providerId: string;
  model: string;
  mode: PermissionMode;
  setSessionId: Dispatch<SetStateAction<string | null>>;
  setSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  setSession: Dispatch<SetStateAction<SessionDetail | null>>;
  setUi: Dispatch<SetStateAction<RunUiState>>;
  setProviderId: Dispatch<SetStateAction<string>>;
  setModel: Dispatch<SetStateAction<string>>;
  setMode: Dispatch<SetStateAction<PermissionMode>>;
  activeSessionRef: MutableRefObject<string | null>;
  /** Confirms discarding dirty RunPanel edits; true when clean or accepted. */
  confirmLeave: () => boolean;
  /** Clears a remembered discard confirmation (commit, failure, rejection). */
  resetDiscardConfirmation: () => void;
  /** Run generation from the stream hook; bumps synchronously at send start. */
  runGenerationRef: MutableRefObject<number>;
  allowedModesRef: MutableRefObject<PermissionMode[] | null>;
  creatingRef: MutableRefObject<boolean>;
  showToast: (message: string) => void;
  startRunPolling: (id: string) => void;
  clearRunPolling: () => void;
}
/** Session lifecycle actions that do not belong to the streaming run itself. */
export function useSessionActions({
  sessionId,
  sessions,
  running,
  providerId,
  model,
  mode,
  setSessionId,
  setSessions,
  setSession,
  setUi,
  setProviderId,
  setModel,
  setMode,
  activeSessionRef,
  confirmLeave,
  resetDiscardConfirmation,
  runGenerationRef,
  allowedModesRef,
  creatingRef,
  showToast,
  startRunPolling,
  clearRunPolling,
}: SessionActionDeps) {
  const loadGeneration = useRef(0);
  const deletedIdsRef = useRef(new Set<string>());
  const deletingRef = useRef(false);
  const [deleteInFlight, setDeleteInFlight] = useState(false);
  const pendingRewindRefreshRef = useRef<string | null>(null);
  const loadSessionRef = useRef<((id: string) => Promise<void>) | null>(null);
  const runningRef = useRef(running);
  useEffect(() => {
    runningRef.current = running;
  }, [running]);
  const switchingToRef = useRef<string | null>(null);
  const contentRevisionRef = useRef(0);
  const switchSeqRef = useRef(0);
  const [sessionLoadError, setSessionLoadError] = useState<string | null>(null);
  const [failedSessionId, setFailedSessionId] = useState<string | null>(null);
  // Latest-selection mirrors: delete resolutions judge the current session.
  const sessionsRef = useRef(sessions);
  const failedSessionIdRef = useRef(failedSessionId);
  useEffect(() => {
    sessionsRef.current = sessions;
    failedSessionIdRef.current = failedSessionId;
  }, [sessions, failedSessionId]);
  // Pending switch target: submits hold so a send cannot race its commit.
  const [switchingToSessionId, setSwitchingToSessionId] = useState<string | null>(null);

  const restoreMode = useCallback(
    (stored: PermissionMode): PermissionMode => {
      const allowed = allowedModesRef.current;
      return allowed && !allowed.includes(stored) ? (allowed[0] ?? stored) : stored;
    },
    [allowedModesRef],
  );

  const loadSession = useCallback(
    async (id: string) => {
      const generation = ++loadGeneration.current;
      const runGenerationAtStart = runGenerationRef.current;
      const contentRevisionAtStart = contentRevisionRef.current;
      let payload: SessionPayload;
      try {
        payload = await apiFetch<SessionPayload>(`/api/sessions/${encodeURIComponent(id)}`);
      } catch (error) {
        if (generation === loadGeneration.current) {
          resetDiscardConfirmation();
          const previousId = activeSessionRef.current;
          if (deletedIdsRef.current.has(id)) {
          } else if (previousId && previousId !== id) {
            setSessionId(previousId);
            setSessionLoadError(null);
            setFailedSessionId(null);
          } else if (!previousId) {
            setSessionLoadError(error instanceof Error ? error.message : 'Failed to load session.');
            setFailedSessionId(id);
          }
          const pendingRewind = pendingRewindRefreshRef.current;
          if (pendingRewind && activeSessionRef.current === pendingRewind) {
            pendingRewindRefreshRef.current = null;
            void loadSessionRef.current?.(pendingRewind).catch(() => undefined);
          }
        }
        throw error;
      }
      if (generation !== loadGeneration.current) {
        // Superseded switch: its discard acceptance is spent with it.
        resetDiscardConfirmation();
        return;
      }
      if (deletedIdsRef.current.has(id)) {
        resetDiscardConfirmation();
        return;
      }
      if (runGenerationRef.current !== runGenerationAtStart) {
        resetDiscardConfirmation();
        return;
      }
      if (contentRevisionRef.current !== contentRevisionAtStart) {
        resetDiscardConfirmation();
        return;
      }
      const previousId = activeSessionRef.current;
      // Edits made while loading were never click-confirmed; recheck.
      if (previousId && previousId !== id && !confirmLeave()) {
        resetDiscardConfirmation();
        showToast('Stayed on the current session; unsaved run settings were kept.');
        return;
      }
      resetDiscardConfirmation();
      pendingRewindRefreshRef.current = null;
      setSessionLoadError(null);
      setFailedSessionId(null);
      const detail = payload.session;
      activeSessionRef.current = id;
      // Commit selection only now that detail loaded (no unloaded highlight).
      setSessionId(id);
      setSession(detail);
      setProviderId(detail.providerId);
      setModel(detail.model);
      setMode(restoreMode(detail.permissionMode));
      const hydrated = hydratePending(payload.pending);
      setUi((previous) => ({
        ...previous,
        messages: detail.messages,
        todos: detail.todos,
        run: detail.status === 'running' ? { ...IDLE_RUN, status: 'running' } : IDLE_RUN,
        approvals: hydrated.approvals,
        questions: hydrated.questions,
        subagentLogs: {},
        workspaceVersion: previous.workspaceVersion + 1,
      }));
      if (detail.status === 'running') startRunPolling(id);
      else clearRunPolling();
    },
    [
      activeSessionRef,
      clearRunPolling,
      loadGeneration,
      confirmLeave,
      resetDiscardConfirmation,
      runGenerationRef,
      restoreMode,
      showToast,
      setMode,
      setModel,
      setProviderId,
      setSession,
      setSessionId,
      setUi,
      startRunPolling,
    ],
  );

  useEffect(() => {
    loadSessionRef.current = loadSession;
  }, [loadSession]);

  // Superseding a switch invalidates its token (no stranded flag).
  const clearSwitching = useCallback(() => {
    switchSeqRef.current += 1;
    setSwitchingToSessionId(null);
    switchingToRef.current = null;
    pendingRewindRefreshRef.current = null;
  }, []);

  const selectSession = useCallback(
    (id: string): boolean => {
      if (creatingRef.current) {
        showToast('Still creating the new session.');
        return false;
      }
      // Selection during a delete would race its resolution.
      if (deletingRef.current) return false;
      if (id === sessionId) {
        if (running) {
          showToast('A run is in progress in this session.');
          return false;
        }
        // Re-clicking active refreshes and supersedes a pending switch.
        clearSwitching();
        void loadSession(id).catch((error: unknown) => {
          showToast(error instanceof Error ? error.message : 'Failed to load session.');
        });
        return true;
      }
      if (running) {
        showToast('Stop the current run before switching sessions.');
        return false;
      }
      if (!confirmLeave()) {
        resetDiscardConfirmation();
        return false;
      }
      const switchSeq = ++switchSeqRef.current;
      setSwitchingToSessionId(id);
      switchingToRef.current = id;
      void loadSession(id)
        .catch((error: unknown) => {
          showToast(error instanceof Error ? error.message : 'Failed to load session.');
        })
        .finally(() => {
          if (switchSeqRef.current === switchSeq) {
            setSwitchingToSessionId(null);
            switchingToRef.current = null;
          }
        });
      return true;
    },
    [
      clearSwitching,
      confirmLeave,
      creatingRef,
      loadSession,
      resetDiscardConfirmation,
      running,
      sessionId,
      showToast,
    ],
  );

  const newSession = useCallback(async (): Promise<string | null> => {
    if (running) {
      showToast('Stop the current run before starting a new session.');
      return null;
    }
    if (deletingRef.current) {
      showToast('Finishing the delete first.');
      return null;
    }
    if (!confirmLeave()) {
      resetDiscardConfirmation();
      return null;
    }
    loadGeneration.current += 1;
    // Creation supersedes any pending switch: invalidation must pair with the flag.
    clearSwitching();
    creatingRef.current = true;
    let createdId: string | null = null;
    try {
      const { session: created } = await apiFetch<{ session: SessionDetail }>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ model, providerId, permissionMode: mode }),
      });
      if (!confirmLeave()) {
        resetDiscardConfirmation();
        setSessions((previous) => [created, ...previous]);
        showToast('Stayed on the current session; unsaved run settings were kept.');
        return null;
      }
      createdId = created.id;
      resetDiscardConfirmation();
      clearSwitching();
      setSessions((previous) => [created, ...previous]);
      setSessionId(created.id);
      activeSessionRef.current = created.id;
      setSession(created);
      setSessionLoadError(null);
      setFailedSessionId(null);
      setMode(created.permissionMode);
      setUi((previous) => ({
        ...INITIAL_RUN_UI,
        workspaceVersion: previous.workspaceVersion + 1,
      }));
    } catch (error) {
      resetDiscardConfirmation();
      clearSwitching();
      showToast(error instanceof Error ? error.message : 'Failed to create session.');
      return null;
    } finally {
      creatingRef.current = false;
    }
    return createdId;
  }, [
    activeSessionRef,
    clearSwitching,
    confirmLeave,
    creatingRef,
    loadGeneration,
    resetDiscardConfirmation,
    mode,
    model,
    providerId,
    running,
    setMode,
    setSession,
    setSessionId,
    setSessionLoadError,
    setSessions,
    setUi,
    showToast,
  ]);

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
            }
          }
        }
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Failed to delete session.');
        return serverDeleted;
      } finally {
        deletingRef.current = false;
        setDeleteInFlight(false);
      }
      return true;
    },
    [
      activeSessionRef,
      clearSwitching,
      creatingRef,
      loadSession,
      running,
      setSession,
      setSessionId,
      setSessions,
      setUi,
      showToast,
    ],
  );

  const { rewind, approve, answer, handleSessionChanged } = useSessionRefresh({
    sessionId,
    deletedIdsRef,
    running,
    runningRef,
    runGenerationRef,
    contentRevisionRef,
    pendingRewindRefreshRef,
    loadSession,
    switchingToRef,
    loadGeneration,
    activeSessionRef,
    restoreMode,
    setSession,
    setSessions,
    setUi,
    setProviderId,
    setModel,
    setMode,
    showToast,
  });

  return {
    deleteInFlight,
    deletedIdsRef,
    loadSession,
    sessionLoadError,
    failedSessionId,
    switchingToSessionId,
    selectSession,
    newSession,
    deleteSession,
    rewind,
    approve,
    answer,
    handleSessionChanged,
  };
}
