'use client';

import {
  useCallback,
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
  allowedModesRef,
  creatingRef,
  showToast,
  startRunPolling,
  clearRunPolling,
}: SessionActionDeps) {
  // A slow session load must never clobber a newer selection: every switch
  // bumps this generation, and only the newest load may apply its result.
  // Without this, "New session" clicked while an earlier load is in flight
  // gets overwritten the moment that load lands (seen live in e2e).
  const loadGeneration = useRef(0);
  // Latest detail-load failure, surfaced by the shell when no session
  // detail is loaded so a failed load does not masquerade as an empty state.
  const [sessionLoadError, setSessionLoadError] = useState<string | null>(null);
  // The session whose load actually failed. Selection only commits on a
  // successful load, so sessionId can still point at the previous session
  // here; Retry must target this id, not the stale selection.
  const [failedSessionId, setFailedSessionId] = useState<string | null>(null);
  // Target of a user-initiated session switch still loading. Submits are
  // held while a switch pends, so a send cannot race the commit that
  // replaces the transcript underneath it. Boot, refresh, creation, and
  // delete-replacement loads deliberately do not set this.
  const [switchingToSessionId, setSwitchingToSessionId] = useState<string | null>(null);

  // A stored mode the current config no longer offers (Vercel auto-only)
  // must not override the config sync that ran before this load.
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
      let payload: SessionPayload;
      try {
        payload = await apiFetch<SessionPayload>(`/api/sessions/${encodeURIComponent(id)}`);
      } catch (error) {
        if (generation === loadGeneration.current) {
          const previousId = activeSessionRef.current;
          if (previousId && previousId !== id) {
            // Keep sidebar highlight, draft scope, header, and transcript
            // on the session that is actually loaded.
            setSessionId(previousId);
            setSessionLoadError(null);
            setFailedSessionId(null);
          } else if (!previousId) {
            setSessionLoadError(error instanceof Error ? error.message : 'Failed to load session.');
            setFailedSessionId(id);
          }
          // Same-session refresh failure: the loaded session stays on
          // screen and the caller toasts; recording a banner error here
          // would surface it later against an unrelated empty workspace.
        }
        throw error;
      }
      if (generation !== loadGeneration.current) return;
      const previousId = activeSessionRef.current;
      // Edits made to the loaded session while this switch was in flight
      // were never covered by the click-time discard prompt; recheck now,
      // before anything commits, and stay put if the user declines.
      if (previousId && previousId !== id && !confirmLeave()) {
        showToast('Stayed on the current session; unsaved run settings were kept.');
        return;
      }
      setSessionLoadError(null);
      setFailedSessionId(null);
      const detail = payload.session;
      activeSessionRef.current = id;
      // Selection commits only now that the detail actually loaded, so the
      // sidebar highlight and draft scope never point at a session whose
      // transcript is not on screen.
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

  const selectSession = useCallback(
    (id: string) => {
      if (creatingRef.current) {
        showToast('Still creating the new session.');
        return;
      }
      if (running && id !== sessionId) {
        showToast('Stop the current run before switching sessions.');
        return;
      }
      if (id === sessionId && !running) {
        // Re-clicking the active session still refreshes pending state.
        void loadSession(id).catch((error: unknown) => {
          showToast(error instanceof Error ? error.message : 'Failed to load session.');
        });
        return;
      }
      setSwitchingToSessionId(id);
      void loadSession(id)
        .catch((error: unknown) => {
          showToast(error instanceof Error ? error.message : 'Failed to load session.');
        })
        .finally(() => {
          setSwitchingToSessionId((previous) => (previous === id ? null : previous));
        });
    },
    [creatingRef, loadSession, running, sessionId, showToast],
  );

  const newSession = useCallback(async () => {
    if (running) {
      showToast('Stop the current run before starting a new session.');
      return;
    }
    loadGeneration.current += 1;
    // Own the creation lock here so every entry point (sidebar button,
    // keyboard shortcut, shell wrapper) is covered; the wrapper also sets
    // it, which is harmless because nothing in this path rejects on it.
    creatingRef.current = true;
    try {
      const { session: created } = await apiFetch<{ session: SessionDetail }>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ model, providerId, permissionMode: mode }),
      });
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
      showToast(error instanceof Error ? error.message : 'Failed to create session.');
    } finally {
      creatingRef.current = false;
    }
  }, [
    activeSessionRef,
    creatingRef,
    loadGeneration,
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

  const deleteSession = useCallback(
    async (id: string) => {
      if (running) {
        showToast('Stop the current run before deleting sessions.');
        return;
      }
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
        // A load error recorded for the deleted session (or an empty
        // workspace) must not outlive it as a stale banner; an error
        // recorded for a different session stays untouched.
        if (failedSessionId === id) {
          setSessionLoadError(null);
          setFailedSessionId(null);
        }
        const remaining = sessions.filter((item) => item.id !== id);
        setSessions(remaining);
        if (sessionId === id) {
          setSessionId(null);
          activeSessionRef.current = null;
          setSession(null);
          setUi(INITIAL_RUN_UI);
          if (remaining[0]) {
            setSessionId(remaining[0].id);
            await loadSession(remaining[0].id);
          }
        }
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Failed to delete session.');
      }
    },
    [
      activeSessionRef,
      failedSessionId,
      loadSession,
      running,
      sessionId,
      sessions,
      setSession,
      setSessionId,
      setSessions,
      setUi,
      showToast,
    ],
  );

  const rewind = useCallback(
    async (messageId: string, rewindMode: 'code' | 'conversation' | 'both') => {
      if (!sessionId) return;
      if (running) {
        showToast('Stop the running agent before rewinding.');
        return;
      }
      try {
        const result = await apiFetch<{
          ok: boolean;
          restoredFiles: number;
          removedFiles: number;
          removedMessages: number;
          skippedPaths: string[];
          session: SessionDetail;
        }>(`/api/sessions/${encodeURIComponent(sessionId)}/rewind`, {
          method: 'POST',
          body: JSON.stringify({ messageId, mode: rewindMode }),
        });
        setSession(result.session);
        setUi((previous) => ({
          ...previous,
          messages: result.session.messages,
          todos: result.session.todos,
          streamingId: null,
          run: IDLE_RUN,
          approvals: {},
          questions: {},
          subagentLogs: {},
          workspaceVersion: previous.workspaceVersion + 1,
        }));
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
    [running, sessionId, setSession, setUi, showToast],
  );

  const approve = useCallback(
    async (callId: string, decision: 'allow' | 'deny', always = false, comment?: string) => {
      try {
        await apiFetch('/api/approvals', {
          method: 'POST',
          body: JSON.stringify({ callId, decision, always, ...(comment ? { comment } : {}) }),
        });
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Failed to submit approval.');
      }
    },
    [showToast],
  );

  const answer = useCallback(
    async (callId: string, text: string) => {
      try {
        await apiFetch('/api/questions', {
          method: 'POST',
          body: JSON.stringify({ callId, answer: text }),
        });
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Failed to submit answer.');
      }
    },
    [showToast],
  );

  const handleSessionChanged = useCallback(async () => {
    if (!sessionId) return;
    const changedId = sessionId;
    const refreshGeneration = loadGeneration.current;
    if (running) {
      showToast('Wait for the run to finish before changing session settings.');
      return;
    }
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
      if (loadGeneration.current !== refreshGeneration) return;
      setSession(detail.session);
      setSessions(list.sessions);
      setProviderId(detail.session.providerId);
      setModel(detail.session.model);
      setMode(restoreMode(detail.session.permissionMode));
      setUi((previous) => ({
        ...previous,
        messages: detail.session.messages,
        todos: detail.session.todos,
      }));
    } catch (error) {
      if (activeSessionRef.current === changedId && loadGeneration.current === refreshGeneration) {
        showToast(error instanceof Error ? error.message : 'Failed to reload the session.');
      }
    }
  }, [
    activeSessionRef,
    restoreMode,
    running,
    sessionId,
    setMode,
    setModel,
    setProviderId,
    setSession,
    setSessions,
    setUi,
    showToast,
  ]);

  return {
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
