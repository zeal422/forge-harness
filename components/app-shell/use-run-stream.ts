'use client';

import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { apiFetch } from '@/lib/client/api';
import { consumeSse } from '@/lib/client/sse';
import { localId } from '@/lib/client/hooks';
import type { PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';
import { IDLE_RUN } from '@/lib/client/types';
import { applyRunEvent, type RunUiState } from '@/lib/client/run-events';
import {
  composerImagesToMeta,
  hydratePending,
  nowIso,
  type SessionPayload,
} from '@/lib/client/transcript';
import type { AgentEvent } from '@/lib/agent/types';
import type { ComposerImage } from '../composer';

export interface RunStreamDeps {
  sessionId: string | null;
  running: boolean;
  model: string;
  providerId: string;
  mode: PermissionMode;
  setMode: (mode: PermissionMode) => void;
  setSessionId: (id: string | null) => void;
  setSession: Dispatch<SetStateAction<SessionDetail | null>>;
  setSessions: (updater: (previous: SessionSummary[]) => SessionSummary[]) => void;
  setUi: Dispatch<SetStateAction<RunUiState>>;
  activeSessionRef: MutableRefObject<string | null>;
  runStreamController: MutableRefObject<AbortController | null>;
  showToast: (message: string) => void;
  startRunPolling: (id: string) => void;
  clearRunPolling: () => void;
}

/** Owns the SSE lifecycle: event application, send, steering, stop and resync. */
export function useRunStream({
  sessionId,
  running,
  model,
  providerId,
  mode,
  setMode,
  setSessionId,
  setSession,
  setSessions,
  setUi,
  activeSessionRef,
  runStreamController,
  showToast,
  startRunPolling,
  clearRunPolling,
}: RunStreamDeps) {
  const handleEvent = useCallback(
    (raw: unknown) => {
      const event = raw as AgentEvent;
      if (event.type === 'config_warning') {
        showToast(`forge.json: ${event.messages.join(' · ')}`);
        return;
      }
      setUi((previous) => applyRunEvent(previous, event));
    },
    [setUi, showToast],
  );

  /** Re-syncs the transcript and list from the server after a stream ends. */
  const resyncAfterRun = useCallback(
    async (id: string) => {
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
        setSession(detail.session);
        setSessions(() => list.sessions);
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
              run: { ...previous.run, status: 'error', error: 'The run ended with an error.' },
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
      } catch {
        setUi((previous) =>
          previous.run.status === 'running'
            ? {
                ...previous,
                run: { ...previous.run, status: 'error', error: 'Lost the run stream.' },
              }
            : previous,
        );
      }
    },
    [setSession, setSessions, setUi, startRunPolling],
  );

  const sendMessage = useCallback(
    async (content: string, images: ComposerImage[] = []) => {
      // Mid-run steering: while a run is active the message is queued
      // server-side and delivered at the next turn boundary. Images only ride
      // along on a fresh run; steering stays text-only.
      if (running) {
        if (!sessionId) return;
        const optimisticId = localId();
        setUi((previous) => ({
          ...previous,
          messages: [
            ...previous.messages,
            {
              id: optimisticId,
              sessionId,
              role: 'user',
              content,
              meta: {},
              createdAt: nowIso(),
              toolCalls: [],
            },
          ],
        }));
        try {
          const response = await fetch(`/api/sessions/${sessionId}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content }),
          });
          const contentType = response.headers.get('content-type') ?? '';
          if (!response.ok) {
            const body = (await response.json().catch(() => null)) as { error?: string } | null;
            throw new Error(body?.error ?? `Request failed with status ${response.status}`);
          }
          if (contentType.includes('text/event-stream')) {
            // The server-side run ended between render and click: the "steer"
            // POST actually started a fresh run and answered with an SSE
            // stream. Consume it exactly like the main path instead of
            // failing to parse it as JSON.
            setUi((previous) => ({ ...previous, run: { ...IDLE_RUN, status: 'running' } }));
            const controller = new AbortController();
            runStreamController.current?.abort();
            runStreamController.current = controller;
            await consumeSse(response, handleEvent, controller.signal);
          }
        } catch (error) {
          showToast(error instanceof Error ? error.message : 'Failed to send the message.');
          await resyncAfterRun(sessionId).catch(() => undefined);
        }
        return;
      }
      let activeId = sessionId;
      let effectiveMode = mode;
      if (!activeId) {
        try {
          const { session: created } = await apiFetch<{ session: SessionDetail }>('/api/sessions', {
            method: 'POST',
            body: JSON.stringify({ model, providerId, permissionMode: mode }),
          });
          activeId = created.id;
          effectiveMode = created.permissionMode;
          setMode(effectiveMode);
          setSessions((previous) => [created, ...previous]);
          setSessionId(created.id);
          activeSessionRef.current = created.id;
          setSession(created);
          setUi((previous) => ({ ...previous, messages: [], todos: [] }));
        } catch (error) {
          showToast(error instanceof Error ? error.message : 'Failed to create session.');
          return;
        }
      }
      const runSessionId = activeId;
      const timestamp = nowIso();
      const optimisticId = localId();
      setUi((previous) => ({
        ...previous,
        messages: [
          ...previous.messages,
          {
            id: optimisticId,
            sessionId: runSessionId,
            role: 'user',
            content,
            meta: images.length > 0 ? { images: composerImagesToMeta(images) } : {},
            createdAt: timestamp,
            toolCalls: [],
          },
        ],
        run: { ...IDLE_RUN, status: 'running' },
        approvals: {},
        questions: {},
        subagentLogs: {},
      }));
      setSession((previous) =>
        previous
          ? {
              ...previous,
              title: previous.title === 'New session' ? content.slice(0, 64) : previous.title,
              model,
              providerId,
              permissionMode: effectiveMode,
            }
          : previous,
      );
      setSessions((previous) =>
        previous.map((item) =>
          item.id === runSessionId
            ? {
                ...item,
                title: item.title === 'New session' ? content.slice(0, 64) : item.title,
                model,
                providerId,
                permissionMode: effectiveMode,
              }
            : item,
        ),
      );
      clearRunPolling();

      const controller = new AbortController();
      runStreamController.current?.abort();
      runStreamController.current = controller;

      try {
        const response = await fetch(`/api/sessions/${runSessionId}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content,
            ...(images.length > 0 ? { images: composerImagesToMeta(images) } : {}),
            model,
            providerId,
            permissionMode: effectiveMode,
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? `Request failed with status ${response.status}`);
        }
        await consumeSse(response, handleEvent, controller.signal);
      } catch (error) {
        if ((error as Error).name !== 'AbortError') {
          setUi((previous) => ({
            ...previous,
            run: {
              ...previous.run,
              status: 'error',
              error: error instanceof Error ? error.message : 'The run failed.',
            },
          }));
        }
      } finally {
        runStreamController.current = null;
        await resyncAfterRun(runSessionId);
      }
    },
    [
      activeSessionRef,
      clearRunPolling,
      handleEvent,
      mode,
      model,
      providerId,
      resyncAfterRun,
      running,
      sessionId,
      setSession,
      setMode,
      setSessionId,
      setSessions,
      setUi,
      showToast,
      runStreamController,
    ],
  );

  const stop = useCallback(async () => {
    if (!sessionId) return;
    runStreamController.current?.abort();
    runStreamController.current = null;
    clearRunPolling();
    try {
      await apiFetch(`/api/sessions/${sessionId}/abort`, { method: 'POST', body: '{}' });
      setUi((previous) => ({
        ...previous,
        run:
          previous.run.status === 'running' ? { ...previous.run, status: 'aborted' } : previous.run,
      }));
      await new Promise((resolve) => setTimeout(resolve, 500));
      const { session: detail } = await apiFetch<SessionPayload>(
        `/api/sessions/${encodeURIComponent(sessionId)}`,
      );
      setSession(detail);
      setUi((previous) => ({
        ...previous,
        messages: detail.messages,
        todos: detail.todos,
        approvals: {},
        questions: {},
      }));
    } catch {
      // The run may have finished between the render and the click.
    }
  }, [clearRunPolling, runStreamController, sessionId, setSession, setUi]);

  return { handleEvent, resyncAfterRun, sendMessage, stop };
}
