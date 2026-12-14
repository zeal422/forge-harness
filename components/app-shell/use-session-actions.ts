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
  allowedModesRef: MutableRefObject<PermissionMode[] | null>;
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
  allowedModesRef,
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
          setSessionLoadError(error instanceof Error ? error.message : 'Failed to load session.');
        }
        throw error;
      }
      if (generation !== loadGeneration.current) return;
      setSessionLoadError(null);
      const detail = payload.session;
      activeSessionRef.current = id;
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
      restoreMode,
      setMode,
      setModel,
      setProviderId,
      setSession,
      setUi,
      startRunPolling,
    ],
  );

  const selectSession = useCallback(
    (id: string) => {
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
      setSessionId(id);
      void loadSession(id).catch((error: unknown) => {
        showToast(error instanceof Error ? error.message : 'Failed to load session.');
      });
    },
    [loadSession, running, sessionId, setSessionId, showToast],
  );

  const newSession = useCallback(async () => {
    if (running) {
      showToast('Stop the current run before starting a new session.');
      return;
    }
    loadGeneration.current += 1;
    try {
      const { session: created } = await apiFetch<{ session: SessionDetail }>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ model, providerId, permissionMode: mode }),
      });
      setSessions((previous) => [created, ...previous]);
      setSessionId(created.id);
      activeSessionRef.current = created.id;
      setSession(created);
      setMode(created.permissionMode);
      setUi((previous) => ({
        ...INITIAL_RUN_UI,
        workspaceVersion: previous.workspaceVersion + 1,
      }));
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to create session.');
    }
  }, [
    activeSessionRef,
    loadGeneration,
    mode,
    model,
    providerId,
    running,
    setMode,
    setSession,
    setSessionId,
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
    if (running) {
      showToast('Wait for the run to finish before changing session settings.');
      return;
    }
    try {
      const [detail, list] = await Promise.all([
        apiFetch<SessionPayload>(`/api/sessions/${sessionId}`),
        apiFetch<{ sessions: SessionSummary[] }>('/api/sessions'),
      ]);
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
      showToast(error instanceof Error ? error.message : 'Failed to reload the session.');
    }
  }, [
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
    selectSession,
    newSession,
    deleteSession,
    rewind,
    approve,
    answer,
    handleSessionChanged,
  };
}
