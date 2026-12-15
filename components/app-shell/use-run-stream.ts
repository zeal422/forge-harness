'use client';

import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { apiFetch } from '@/lib/client/api';
import { consumeSse } from '@/lib/client/sse';
import { localId } from '@/lib/client/hooks';
import type { PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';
import { IDLE_RUN } from '@/lib/client/types';
import { applyRunEvent, type RunUiState } from '@/lib/client/run-events';
import { composerImagesToMeta, nowIso, type SessionPayload } from '@/lib/client/transcript';
import { useResyncAfterRun } from './use-resync-after-run';
import type { AgentEvent } from '@/lib/agent/types';
import type { ComposerImage } from '../composer';

export interface RunStreamDeps {
  sessionId: string | null;
  running: boolean;
  messageCount: number;
  creatingRef: MutableRefObject<boolean>;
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
  onSteerFailed: (sessionId: string, content: string) => void;
  startRunPolling: (id: string) => void;
  clearRunPolling: () => void;
}

/** Owns the SSE lifecycle: event application, send, steering, stop and resync. */
export function useRunStream({
  sessionId,
  running,
  messageCount,
  creatingRef,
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
  onSteerFailed,
  startRunPolling,
  clearRunPolling,
}: RunStreamDeps) {
  const messageCountRef = useRef(messageCount);
  useEffect(() => {
    messageCountRef.current = messageCount;
  }, [messageCount]);
  // The loop persists the user message before emitting run_started, so
  // having seen that event proves a later error happened after persistence.
  const sawRunStartedRef = useRef(false);
  const sendSeqRef = useRef(0);
  // Main sends only: steering bumps sendSeqRef (run generation for resync
  // invalidation) but must not invalidate the main send's own verdict.
  const mainSendSeqRef = useRef(0);

  const handleEvent = useCallback(
    (raw: unknown) => {
      const event = raw as AgentEvent;
      if (event.type === 'run_started') sawRunStartedRef.current = true;
      if (event.type === 'config_warning') {
        showToast(`forge.json: ${event.messages.join(' · ')}`);
        return;
      }
      setUi((previous) => applyRunEvent(previous, event));
    },
    [setUi, showToast],
  );

  const resyncAfterRun = useResyncAfterRun({
    activeSessionRef,
    sendSeqRef,
    runStartedRef: sawRunStartedRef,
    setSession,
    setSessions,
    setUi,
    startRunPolling,
  });

  const sendMessage = useCallback(
    async (content: string, images: ComposerImage[] = []) => {
      ++sendSeqRef.current;
      if (creatingRef.current) {
        // A sidebar New session (or this hook's own create for a previous
        // submit) is still landing; starting a run now would either run on
        // the old session under a UI that is about to reset, or create a
        // second session in parallel. Surface it as a failed send so the
        // draft restores instead of vanishing into the wrong session.
        setUi((previous) => ({
          ...previous,
          run: {
            ...previous.run,
            status: 'error',
            error: 'Still creating the new session.',
            errorPersisted: false,
            errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
          },
        }));
        return;
      }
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
        let steerStreamStarted = false;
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
            setUi((previous) => ({
              ...previous,
              run: {
                ...IDLE_RUN,
                status: 'running',
                errorAttempt: previous.run.errorAttempt,
                pendingUserIndex: Math.max(0, previous.messages.length - 1),
              },
            }));
            const controller = new AbortController();
            runStreamController.current?.abort();
            runStreamController.current = controller;
            steerStreamStarted = true;
            try {
              await consumeSse(response, handleEvent, controller.signal);
            } finally {
              if (runStreamController.current === controller) {
                runStreamController.current = null;
              }
            }
          }
        } catch (error) {
          showToast(error instanceof Error ? error.message : 'Failed to send the message.');
          // The steer text was cleared from the composer on send; a POST
          // that never started a run must give it back instead of losing
          // it. Once a stream started, the message may have persisted.
          if (!steerStreamStarted && activeSessionRef.current === sessionId) {
            onSteerFailed(sessionId, content);
          }
          await resyncAfterRun(sessionId).catch(() => undefined);
        }
        return;
      }
      sawRunStartedRef.current = false;
      const mainSendSeq = ++mainSendSeqRef.current;
      let activeId = sessionId;
      let effectiveMode = mode;
      let baseCount = messageCountRef.current;
      if (!activeId) {
        creatingRef.current = true;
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
          baseCount = 0;
        } catch (error) {
          showToast(error instanceof Error ? error.message : 'Failed to create session.');
          setUi((previous) => ({
            ...previous,
            run: {
              ...previous.run,
              status: 'error',
              error: error instanceof Error ? error.message : 'Failed to create session.',
              errorPersisted: false,
              errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
            },
          }));
          return;
        } finally {
          creatingRef.current = false;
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
        run: {
          ...IDLE_RUN,
          status: 'running',
          errorAttempt: previous.run.errorAttempt,
          pendingUserIndex: previous.messages.length,
        },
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
              errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
            },
          }));
        }
      } finally {
        // Only clear the slot this send owns: an older aborted stream
        // settling late must not strand a newer send's controller.
        if (runStreamController.current === controller) {
          runStreamController.current = null;
        }
        const settledCount = await resyncAfterRun(runSessionId);
        // run_started is proof the loop already persisted the user message,
        // whatever the settled count says; the count only decides when no
        // run ever started. A newer send owns the state by now: skip.
        const persisted =
          sawRunStartedRef.current || (settledCount !== null && settledCount > baseCount);
        if (mainSendSeqRef.current === mainSendSeq && activeSessionRef.current === runSessionId) {
          setUi((previous) =>
            previous.run.status === 'error'
              ? { ...previous, run: { ...previous.run, errorPersisted: persisted } }
              : previous,
          );
        }
      }
    },
    [
      activeSessionRef,
      clearRunPolling,
      creatingRef,
      handleEvent,
      mode,
      model,
      onSteerFailed,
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
    const stoppedId = sessionId;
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
        `/api/sessions/${encodeURIComponent(stoppedId)}`,
      );
      if (activeSessionRef.current !== stoppedId) return;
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
  }, [activeSessionRef, clearRunPolling, runStreamController, sessionId, setSession, setUi]);

  return { handleEvent, resyncAfterRun, sendMessage, stop };
}
