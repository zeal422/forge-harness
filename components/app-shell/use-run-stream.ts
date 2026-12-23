'use client';

import { useCallback, useEffect, useRef } from 'react';
import { apiFetch } from '@/lib/client/api';
import { consumeSse } from '@/lib/client/sse';
import { localId } from '@/lib/client/hooks';
import type { SessionDetail } from '@/lib/types';
import { IDLE_RUN } from '@/lib/client/types';
import { promptEvidenceAtSend } from '@/lib/client/prompt-persistence';
import { rejectedRunState, submissionPersisted, takeRunProof } from '@/lib/client/run-events';
import { composerImagesToMeta, nowIso } from '@/lib/client/transcript';
import { useResyncAfterRun } from './use-resync-after-run';
import { useRunSteering } from './use-run-steering';
import { useRunStop } from './use-run-stop';
import { useStreamEvents } from './use-stream-events';
import type { ComposerImage } from '../composer';

import type { RunStreamDeps } from './run-stream-types';
export type { RunStreamDeps } from './run-stream-types';
/** Owns the SSE lifecycle: event application, send, steering, stop and resync. */
export function useRunStream({
  sessionId,
  running,
  messageCount,
  creatingRef,
  model,
  providerId,
  mode,
  settleMode,
  recordRunStart,
  revertRunStart,
  seedFromSession,
  reconcileServerSession,
  reconcileServerSessions,
  getModeVersion,
  snapshotModeVersions,
  snapshotSessionIds,
  setSessionId,
  setSession,
  setSessions,
  setUi,
  activeSessionRef,
  runStreamController,
  streamIntake,
  clearStreamIntake,
  pendingRevisionRef,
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
  getLazyCreateProjectId,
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
    streamIntake,
    pendingRevisionRef,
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
    clearStreamIntake,
    pendingRevisionRef,
    reconcileServerSession,
    reconcileServerSessions,
    getModeVersion,
    snapshotModeVersions,
    snapshotSessionIds,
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
    clearStreamIntake,
    pendingRevisionRef,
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
      clearStreamIntake();
      pendingRevisionRef.current += 1;
      const sendSeq = ++sendSeqRef.current;
      // Send-time evidence (anchor + prior identical count) from the
      // pre-append transcript; a just-created session starts empty.
      let sendEvidence = promptEvidenceAtSend(
        messagesRef.current,
        content,
        images.map((image) => image.data),
      );
      let activeId = sessionId;
      let createdHere = false;
      let effectiveMode = mode;
      let baseCount = messageCountRef.current;
      if (!activeId) {
        creatingRef.current = true;
        try {
          const lazyProjectId = getLazyCreateProjectId?.() ?? null;
          const createBody: Record<string, unknown> = { model, providerId, permissionMode: mode };
          if (lazyProjectId) createBody.projectId = lazyProjectId;
          const { session: created } = await apiFetch<{ session: SessionDetail }>('/api/sessions', {
            method: 'POST',
            body: JSON.stringify(createBody),
          });
          activeId = created.id;
          createdHere = true;
          effectiveMode = created.permissionMode;
          const displayMode = seedFromSession(created, { activate: true });
          const displayedCreated = { ...created, permissionMode: displayMode };
          setSessions((previous) => [displayedCreated, ...previous]);
          setSessionId(created.id);
          activeSessionRef.current = created.id;
          setSession(displayedCreated);
          setUi((previous) => ({ ...previous, messages: [], todos: [] }));
          baseCount = 0;
          sendEvidence = {
            priorOccurrences: 0,
            anchorId: null,
            priorEvidenceIds: [],
            priorServerOccurrences: 0,
            priorLocalPrompts: [],
          };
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
      // Capture the target session before awaiting the mode queue; after resuming, optimistic
      // visible writes apply only while it is still the active session (POST uses captured id).
      if (!createdHere) effectiveMode = await settleMode(runSessionId);
      if (sendSeqRef.current !== sendSeq) {
        // Stop or a newer send superseded this submission while the mode
        // queue settled: never POST from a stopped generation.
        if (submissionId) onForeignVerdict?.(runSessionId, false, submissionId);
        return;
      }
      const mainSendSeq = (runProofRef.current.seqs.get(runSessionId) ?? 0) + 1;
      runProofRef.current.seqs.set(runSessionId, mainSendSeq);
      const timestamp = nowIso();
      const optimisticId = localId();
      const overlayVersion = recordRunStart(runSessionId, effectiveMode);
      const stillActive = activeSessionRef.current === runSessionId;
      if (stillActive)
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
            pendingPriorEvidenceIds: sendEvidence.priorEvidenceIds,
            pendingPriorServerOccurrences: sendEvidence.priorServerOccurrences,
            pendingPriorLocalPrompts: sendEvidence.priorLocalPrompts,
            submissionId: submissionId ?? null,
          },
          approvals: {},
          questions: {},
          subagentLogs: {},
          setupLogs: [],
        }));
      if (stillActive)
        setSession((previous) =>
          previous && previous.id === runSessionId
            ? {
                ...previous,
                title: previous.title === 'New session' ? content.slice(0, 64) : previous.title,
                model,
                providerId,
              }
            : previous,
        );
      if (stillActive)
        setSessions((previous) =>
          previous.map((item) =>
            item.id === runSessionId
              ? {
                  ...item,
                  title: item.title === 'New session' ? content.slice(0, 64) : item.title,
                  model,
                  providerId,
                }
              : item,
          ),
        );
      const controller = new AbortController();
      if (stillActive) {
        // Ownership rechecked after the settleMode await: a session
        // switch during the wait must not lose the new session's poller
        // or stream controller to this detached send.
        clearRunPolling();
        runStreamController.current?.abort();
        runStreamController.current = controller;
      }
      // A non-2xx response is a definitive refusal before any stream:
      // resync/polling preserve it instead of rejoining.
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
        if (definitiveRejection) revertRunStart(runSessionId, overlayVersion);
        if (
          (error as Error).name !== 'AbortError' &&
          activeSessionRef.current === runSessionId &&
          sendSeqRef.current === sendSeq
        ) {
          setUi((previous) => ({
            ...previous,
            // Rejected sends never persisted: drop the optimistic copy.
            ...(definitiveRejection
              ? { messages: previous.messages.filter((m) => m.id !== optimisticId) }
              : {}),
            run: {
              ...previous.run,
              status: 'error',
              error: error instanceof Error ? error.message : 'The run failed.',
              errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
              // Definitive refusals carry their verdict: the submission
              // settles by id in the finally, and errorPersisted stays
              // unset so restore waits for queued-record sequencing.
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
        if (runStreamController.current === controller) runStreamController.current = null;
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
        // Prompt proof (run_started) is not run settlement: only a clean completion proof or a
        // terminal snapshot settles the run. While unsettled, a detached verdict watch owns the record even if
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
      getLazyCreateProjectId,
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
      clearStreamIntake,
      pendingRevisionRef,
      steer,
      sessionId,
      setSession,
      settleMode,
      recordRunStart,
      revertRunStart,
      seedFromSession,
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
    clearStreamIntake,
    pendingRevisionRef,
    reconcileServerSession,
    getModeVersion,
  });
  return { handleEvent, resyncAfterRun, sendMessage, stop };
}
