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
import type { ChatMessage, PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';
import { IDLE_RUN } from '@/lib/client/types';
import { promptEvidenceAtSend } from '@/lib/client/prompt-persistence';
import {
  rejectedRunState,
  submissionPersisted,
  takeRunProof,
  type RunUiState,
} from '@/lib/client/run-events';
import { composerImagesToMeta, nowIso } from '@/lib/client/transcript';
import { useResyncAfterRun } from './use-resync-after-run';
import { useRunSteering } from './use-run-steering';
import { useRunStop } from './use-run-stop';
import { useStreamEvents } from './use-stream-events';
import type { ComposerImage } from '../composer';

export interface RunStreamDeps {
  sessionId: string | null;
  running: boolean;
  runGenerationRef: MutableRefObject<number>;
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
  /** Verdict for a send; true when a pending restore record consumed it. */
  onForeignVerdict?: (
    sessionId: string | null,
    persisted: boolean,
    submissionId?: string,
  ) => boolean;
  startRunPolling: (id: string) => void;
  clearRunPolling: () => void;
  watchDeferredVerdict: (
    id: string,
    submissionId: string,
    content: string,
    imageData: string[],
    settle: (persisted: boolean) => void,
    evidence?: { baseCount: number; priorOccurrences?: number; anchorId?: string | null },
    options?: { dormant?: boolean; streamGeneration?: number },
  ) => void;
  activateDeferredVerdicts: (id: string, streamGeneration?: number) => void;
  deliverDetailToWatches: (
    id: string,
    detail: SessionDetail,
    generations?: ReadonlySet<number>,
  ) => void;
  messagesRef: MutableRefObject<ChatMessage[]>;
  deletedIdsRef?: MutableRefObject<Set<string>>;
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
  onForeignVerdict,
  startRunPolling,
  clearRunPolling,
  watchDeferredVerdict,
  activateDeferredVerdicts,
  deliverDetailToWatches,
  messagesRef,
  deletedIdsRef,
  runGenerationRef: sendSeqRef,
}: RunStreamDeps) {
  const messageCountRef = useRef(messageCount);
  useEffect(() => {
    messageCountRef.current = messageCount;
  }, [messageCount]);
  const abortStream = useCallback(() => {
    runStreamController.current?.abort();
    runStreamController.current = null;
  }, [runStreamController]);
  const replaceStreamController = useCallback(
    (controller: AbortController) => {
      runStreamController.current?.abort();
      runStreamController.current = controller;
    },
    [runStreamController],
  );
  const clearStreamController = useCallback(
    (controller: AbortController) => {
      if (runStreamController.current === controller) runStreamController.current = null;
    },
    [runStreamController],
  );
  const { runProofRef, handleEvent, runStartedFor } = useStreamEvents({
    sessionId,
    activeSessionRef,
    abortStream,
    setUi,
    showToast,
  });
  const resyncAfterRun = useResyncAfterRun({
    activeSessionRef,
    sendSeqRef,
    runStartedFor,
    setSession,
    setSessions,
    setUi,
    startRunPolling,
    deletedIdsRef,
  });
  const { steer, abortSteer } = useRunSteering({
    sessionId,
    activeSessionRef,
    sendSeqRef,
    messageCountRef,
    runProofRef,
    handleEvent,
    replaceStreamController,
    clearStreamController,
    clearRunPolling,
    startRunPolling,
    watchDeferredVerdict,
    activateDeferredVerdicts,
    messagesRef,
    resyncAfterRun,
    onForeignVerdict,
    onSteerFailed,
    setUi,
    showToast,
  });
  const sendMessage = useCallback(
    async (content: string, images: ComposerImage[] = [], submissionId?: string) => {
      if (creatingRef.current) {
        // Creation still landing: fail the send so the draft restores.
        setUi((previous) => rejectedRunState(previous, 'Still creating the new session.'));
        if (submissionId) onForeignVerdict?.(sessionId, false, submissionId);
        return;
      }
      // Mid-run steering: queued server-side for the next turn; text-only.
      if (running) {
        await steer(content, submissionId);
        return;
      }
      const sendSeq = ++sendSeqRef.current;
      // Send-time evidence (anchor + prior identical count) from the
      // pre-append transcript; a just-created session starts empty.
      let sendEvidence = promptEvidenceAtSend(
        messagesRef.current,
        content,
        images.map((image) => image.data),
      );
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
          sendEvidence = { priorOccurrences: 0, anchorId: null };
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
          // Creation never landed: settle the submission by id so the
          // cleared draft restores into its own (null) scope.
          if (submissionId) onForeignVerdict?.(sessionId, false, submissionId);
          return;
        } finally {
          creatingRef.current = false;
        }
      }
      const runSessionId = activeId;
      const mainSendSeq = (runProofRef.current.seqs.get(runSessionId) ?? 0) + 1;
      runProofRef.current.seqs.set(runSessionId, mainSendSeq);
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
          pendingAnchorId: sendEvidence.anchorId,
          pendingPriorOccurrences: sendEvidence.priorOccurrences,
          submissionId: submissionId ?? null,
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
      // A non-2xx response is a definitive refusal by the server before
      // any stream started. It must not be treated like a lost stream:
      // resync/polling preserve the rejection instead of rejoining.
      let definitiveRejection = false;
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
          definitiveRejection = true;
          const body = (await response.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? `Request failed with status ${response.status}`);
        }
        await consumeSse(
          response,
          (raw: unknown) => handleEvent(raw, mainSendSeq, runSessionId),
          controller.signal,
        );
      } catch (error) {
        if (
          (error as Error).name !== 'AbortError' &&
          activeSessionRef.current === runSessionId &&
          sendSeqRef.current === sendSeq
        ) {
          setUi((previous) => ({
            ...previous,
            run: {
              ...previous.run,
              status: 'error',
              error: error instanceof Error ? error.message : 'The run failed.',
              errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
              // Definitive refusals carry their verdict with them: the
              // submission settles by id in the finally below, and
              // resync must not rejoin a still-running snapshot or
              // rewrite this to completed. errorPersisted deliberately
              // stays unset here so the restore effect does not restore
              // before queued-record sequencing in the finally.
              ...(definitiveRejection
                ? {
                    errorDefinitive: true,
                    pendingUserIndex: null,
                    awaitingVerdict: false,
                  }
                : {}),
            },
          }));
        }
      } finally {
        // Clear only the slot this send owns (late old finalizers).
        if (runStreamController.current === controller) {
          runStreamController.current = null;
        }
        const settled = await resyncAfterRun(runSessionId, sendSeq);
        // This stream is over: dormant queued-steer watches on the run
        // may now fetch terminal evidence instead of polling beside a
        // healthy stream that could not settle them yet.
        activateDeferredVerdicts(runSessionId, sendSeq);
        const settledMessages = settled?.messages ?? null;
        // run_started proof wins; delivered by submission callback.
        const { started, completed } = takeRunProof(runProofRef.current, runSessionId, mainSendSeq);
        const persisted =
          !definitiveRejection &&
          submissionPersisted(
            started,
            completed,
            settledMessages,
            baseCount,
            content,
            images.map((image) => image.data),
            sendEvidence,
          );
        // Prompt proof (run_started) is not run settlement: only a clean
        // completion proof or a terminal snapshot settles the run. While
        // unsettled, a detached verdict watch owns the record even if
        // ownership moves on; polling rejoins the UI while still owned.
        const owned = activeSessionRef.current === runSessionId && sendSeqRef.current === sendSeq;
        const unsettled =
          !definitiveRejection && !completed && (settled === null || settled.status === 'running');
        if (unsettled) {
          if (submissionId) {
            watchDeferredVerdict(
              runSessionId,
              submissionId,
              content,
              images.map((image) => image.data),
              (settledPersisted) =>
                onForeignVerdict?.(runSessionId, settledPersisted, submissionId),
              { baseCount, ...sendEvidence },
            );
          }
          if (owned) {
            setUi((previous) => ({
              ...previous,
              run: { ...previous.run, awaitingVerdict: true },
            }));
            startRunPolling(runSessionId);
          }
        } else {
          onForeignVerdict?.(runSessionId, persisted, submissionId);
        }
      }
    },
    [
      activateDeferredVerdicts,
      activeSessionRef,
      clearRunPolling,
      creatingRef,
      handleEvent,
      mode,
      model,
      onForeignVerdict,
      providerId,
      resyncAfterRun,
      runProofRef,
      sendSeqRef,
      running,
      messagesRef,
      startRunPolling,
      watchDeferredVerdict,
      steer,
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
  const stop = useRunStop({
    sessionId,
    activeSessionRef,
    sendSeqRef,
    clearRunPolling,
    startRunPolling,
    activateDeferredVerdicts,
    deliverDetailToWatches,
    abortStream: () => {
      runStreamController.current?.abort();
      runStreamController.current = null;
      abortSteer();
    },
    setSession,
    setUi,
  });
  return { handleEvent, resyncAfterRun, sendMessage, stop };
}
