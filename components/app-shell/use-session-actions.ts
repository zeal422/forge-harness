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
import { useSessionDelete } from './use-session-delete';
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
  activeSessionRef: MutableRefObject<string | null>;
  /** Confirms discarding dirty RunPanel edits; true when clean or accepted. */
  confirmLeave: () => boolean;
  /** Clears a remembered discard confirmation (commit, failure, rejection). */
  resetDiscardConfirmation: () => void;
  /** Run generation from the stream hook; bumps synchronously at send start. */
  runGenerationRef: MutableRefObject<number>;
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
  seedFromSession: (
    created: { id: string; permissionMode: PermissionMode; updatedAt: string },
    options: { activate: boolean },
  ) => PermissionMode;
  getModeVersion: (sessionId: string) => number;
  snapshotModeVersions: () => Map<string, number>;
  snapshotSessionIds: () => Set<string>;
  creatingRef: MutableRefObject<boolean>;
  showToast: (message: string) => void;
  startRunPolling: (id: string) => void;
  clearRunPolling: () => void;
  clearStreamIntake: () => void;
  pendingRevisionRef: MutableRefObject<number>;
  resetNoSessionComposer: () => void;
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
  activeSessionRef,
  confirmLeave,
  resetDiscardConfirmation,
  runGenerationRef,
  reconcileServerSession,
  reconcileServerSessions,
  seedFromSession,
  getModeVersion,
  snapshotModeVersions,
  snapshotSessionIds,
  creatingRef,
  showToast,
  startRunPolling,
  clearRunPolling,
  clearStreamIntake,
  pendingRevisionRef,
  resetNoSessionComposer,
}: SessionActionDeps) {
  const loadGeneration = useRef(0);
  const deletedIdsRef = useRef(new Set<string>());
  const deletingRef = useRef(false);
  const pendingRewindRefreshRef = useRef<string | null>(null);
  const loadSessionRef = useRef<((id: string) => Promise<void>) | null>(null);
  const runningRef = useRef(running);
  useEffect(() => {
    runningRef.current = running;
  }, [running]);
  const switchingToRef = useRef<string | null>(null);
  const deletingIdsRef = useRef(new Set<string>());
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

  const loadSession = useCallback(
    async (id: string) => {
      const capturedVersion = getModeVersion(id);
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
      clearStreamIntake();
      pendingRevisionRef.current += 1;
      activeSessionRef.current = id;
      // Commit selection only now that detail loaded (no unloaded highlight).
      setSessionId(id);
      const { session: displayed } = reconcileServerSession(id, detail, capturedVersion);
      setSession(displayed);
      setProviderId(displayed.providerId);
      setModel(displayed.model);
      const hydrated = hydratePending(payload.pending);
      setUi((previous) => ({
        ...previous,
        messages: displayed.messages,
        todos: displayed.todos,
        run: displayed.status === 'running' ? { ...IDLE_RUN, status: 'running' } : IDLE_RUN,
        approvals: hydrated.approvals,
        questions: hydrated.questions,
        subagentLogs: {},
        setupLogs: [],
        workspaceVersion: previous.workspaceVersion + 1,
      }));
      if (displayed.status === 'running') startRunPolling(id);
      else clearRunPolling();
    },
    [
      activeSessionRef,
      clearRunPolling,
      loadGeneration,
      confirmLeave,
      resetDiscardConfirmation,
      runGenerationRef,
      clearStreamIntake,
      pendingRevisionRef,
      getModeVersion,
      reconcileServerSession,
      showToast,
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
      // Switching away during a run only detaches this client: the
      // claimed server run keeps going and switch-back rehydrates it
      // through detail plus polling.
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

  const newSession = useCallback(
    async (projectId?: string | null): Promise<string | null> => {
      // Creating a session during a run detaches this client from the old
      // session only; the claimed server run is never aborted here.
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
        // With an active session the server applies defaults; with none, the draft state is sent as-is.
        const hasActiveSession = activeSessionRef.current !== null;
        const { session: created } = await apiFetch<{ session: SessionDetail }>('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({
            ...(hasActiveSession ? {} : { model, providerId, permissionMode: mode }),
            ...(projectId === undefined ? {} : { projectId }),
          }),
        });
        // Purged while creation was in flight: never resurrect it.
        if (deletedIdsRef.current.has(created.id)) {
          resetDiscardConfirmation();
          showToast('The new session was deleted before it finished creating.');
          return null;
        }
        if (!confirmLeave()) {
          resetDiscardConfirmation();
          const displayMode = seedFromSession(created, { activate: false });
          setSessions((previous) => [{ ...created, permissionMode: displayMode }, ...previous]);
          showToast('Stayed on the current session; unsaved run settings were kept.');
          return null;
        }
        createdId = created.id;
        resetDiscardConfirmation();
        clearSwitching();
        const displayMode = seedFromSession(created, { activate: true });
        const displayedCreated = { ...created, permissionMode: displayMode };
        setSessions((previous) => [displayedCreated, ...previous]);
        setSessionId(created.id);
        activeSessionRef.current = created.id;
        setProviderId(created.providerId);
        setModel(created.model);
        setSession(displayedCreated);
        setSessionLoadError(null);
        setFailedSessionId(null);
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
    },
    [
      activeSessionRef,
      clearSwitching,
      confirmLeave,
      creatingRef,
      loadGeneration,
      resetDiscardConfirmation,
      mode,
      model,
      providerId,
      seedFromSession,
      setModel,
      setProviderId,
      setSession,
      setSessionId,
      setSessionLoadError,
      setSessions,
      setUi,
      showToast,
    ],
  );

  const { deleteSession, deleteInFlight, replaceAfterRemoval } = useSessionDelete({
    running,
    creatingRef,
    deletedIdsRef,
    sessionsRef,
    failedSessionIdRef,
    switchingRefs: { switchingToRef, loadGenerationRef: loadGeneration, deletingIdsRef },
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
  });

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
    setSession,
    setSessions,
    setUi,
    setProviderId,
    setModel,
    showToast,
    clearStreamIntake,
    pendingRevisionRef,
    reconcileServerSession,
    reconcileServerSessions,
    getModeVersion,
    snapshotModeVersions,
    snapshotSessionIds,
  });

  return {
    deleteInFlight,
    deletedIdsRef,
    loadSession,
    sessionLoadError,
    failedSessionId,
    switchingToSessionId,
    switchingRefs: { switchingToRef, loadGenerationRef: loadGeneration, deletingIdsRef },
    selectSession,
    newSession,
    deleteFlow: { deleteSession, replaceAfterRemoval },
    rewind,
    approve,
    answer,
    handleSessionChanged,
  };
}
