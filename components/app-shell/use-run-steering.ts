'use client';

import {
  useCallback,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { consumeSse } from '@/lib/client/sse';
import { localId } from '@/lib/client/hooks';
import type { ChatMessage } from '@/lib/types';
import { IDLE_RUN } from '@/lib/client/types';
import { promptEvidenceAtSteer, type PriorLocalPrompt } from '@/lib/client/prompt-persistence';
import {
  submissionPersisted,
  takeRunProof,
  type RunProofMaps,
  type RunUiState,
} from '@/lib/client/run-events';
import { nowIso } from '@/lib/client/transcript';

/**
 * Mid-run steering: text sent while a run is live, queued server-side for
 * the next turn boundary, or escalated to a fresh run when the previous
 * run ended between the client's running check and this POST. Ownership
 * is generation-checked at every await point: a superseded steer never
 * cancels its response body (that would abort the fresh server run via
 * the scoped disconnect), never restarts polling beside a newer stream,
 * and settles its own submission from settled evidence.
 */
export function useRunSteering({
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
  clearStreamIntake,
  pendingRevisionRef,
  setUi,
  showToast,
}: {
  sessionId: string | null;
  activeSessionRef: MutableRefObject<string | null>;
  sendSeqRef: MutableRefObject<number>;
  messageCountRef: MutableRefObject<number>;
  runProofRef: MutableRefObject<RunProofMaps>;
  handleEvent: (raw: unknown, expectedSeq?: number, owningSessionId?: string) => void;
  /** Adopts a takeover stream, aborting the previous one. Owned by the stream hook. */
  replaceStreamController: (controller: AbortController) => void;
  /** Clears the stream slot only if this takeover still owns it. */
  clearStreamController: (controller: AbortController) => void;
  clearRunPolling: () => void;
  startRunPolling: (id: string) => void;
  watchDeferredVerdict: (
    id: string,
    submissionId: string,
    content: string,
    imageData: string[],
    settle: (persisted: boolean) => void,
    evidence?: {
      baseCount: number;
      priorOccurrences?: number;
      anchorId?: string | null;
      priorEvidenceIds?: string[];
      priorServerOccurrences?: number;
      priorLocalPrompts?: PriorLocalPrompt[];
    },
    options?: { dormant?: boolean; streamGeneration?: number },
  ) => void;
  activateDeferredVerdicts: (id: string, streamGeneration?: number) => void;
  messagesRef: MutableRefObject<ChatMessage[]>;
  resyncAfterRun: (
    id: string,
    runGeneration?: number,
    apply?: boolean,
  ) => Promise<{ messages: ChatMessage[]; status: string } | null>;
  onForeignVerdict?: (
    sessionId: string | null,
    persisted: boolean,
    submissionId?: string,
  ) => boolean;
  onSteerFailed: (sessionId: string, content: string) => void;
  clearStreamIntake: () => void;
  pendingRevisionRef: MutableRefObject<number>;
  setUi: Dispatch<SetStateAction<RunUiState>>;
  showToast: (message: string) => void;
}) {
  const steerControllerRef = useRef<AbortController | null>(null);
  const abortSteer = useCallback(() => {
    steerControllerRef.current?.abort();
    steerControllerRef.current = null;
  }, []);

  const steer = useCallback(
    async (content: string, submissionId?: string) => {
      if (!sessionId || !content.trim()) return;
      const steerGeneration = sendSeqRef.current;
      // Steering-marked optimistic ids let the user_message replacement
      // distinguish this copy from the main prompt's plain local id.
      const optimisticId = localId('local-steer');
      const baseSteerCount = messageCountRef.current;
      const steerEvidence = {
        ...promptEvidenceAtSteer(messagesRef.current, content, []),
        baseCount: baseSteerCount,
      };
      setUi((previous) => ({
        ...previous,
        run:
          previous.run.pendingUserIndex == null
            ? { ...previous.run, pendingUserIndex: baseSteerCount }
            : previous.run,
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
      const steerController = new AbortController();
      steerControllerRef.current?.abort();
      steerControllerRef.current = steerController;
      let steerStreamStarted = false;
      const removeOptimistic = () =>
        setUi((previous) => ({
          ...previous,
          messages: previous.messages.filter((message) => message.id !== optimisticId),
        }));
      // Ambiguous acceptance (abort, transport failure, lost ownership):
      // settle only from a terminal snapshot; while the server run may
      // still accept this steer, the detached verdict watch owns it.
      const settleAmbiguous = async () => {
        removeOptimistic();
        const settled = await resyncAfterRun(sessionId, steerGeneration, false);
        if (settled && settled.status !== 'running') {
          const persisted = submissionPersisted(
            false,
            false,
            settled.messages,
            baseSteerCount,
            content,
            [],
            steerEvidence,
          );
          if (submissionId) onForeignVerdict?.(sessionId, persisted, submissionId);
          else if (!persisted) onSteerFailed(sessionId, content);
          return;
        }
        if (submissionId) {
          watchDeferredVerdict(
            sessionId,
            submissionId,
            content,
            [],
            (settledPersisted) => onForeignVerdict?.(sessionId, settledPersisted, submissionId),
            steerEvidence,
          );
        }
      };
      try {
        const response = await fetch(`/api/sessions/${sessionId}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content }),
          signal: steerController.signal,
        });
        const contentType = response.headers.get('content-type') ?? '';
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as { error?: string } | null;
          // A received HTTP refusal is definitive: the server answered
          // and did not queue this steer, so settling needs no watch.
          const failure = new Error(
            body?.error ?? `Request failed with status ${response.status}`,
          ) as Error & { definitive?: boolean };
          failure.definitive = true;
          throw failure;
        }
        // Accepted: detach the request-phase controller so a later steer
        // or Stop cannot abort this live stream body through the fetch
        // signal. The accepted stream belongs to runStreamController.
        if (steerControllerRef.current === steerController) {
          steerControllerRef.current = null;
        }
        if (contentType.includes('text/event-stream')) {
          // Ownership: newer send or switch since this steer began. Never
          // cancel the body: the scoped disconnect would abort the fresh
          // run this request just claimed. Consume it detached and settle
          // this submission from the settled transcript instead.
          if (sendSeqRef.current !== steerGeneration || activeSessionRef.current !== sessionId) {
            removeOptimistic();
            void (async () => {
              await consumeSse(response, () => undefined).catch(() => undefined);
              await settleAmbiguous();
            })();
            return;
          }
          const sendSeq = ++sendSeqRef.current;
          // Fresh SSE run: consume like the main path, UI cleared.
          const steerMainSeq = (runProofRef.current.seqs.get(sessionId) ?? 0) + 1;
          runProofRef.current.seqs.set(sessionId, steerMainSeq);
          clearRunPolling();
          clearStreamIntake();
          pendingRevisionRef.current += 1;
          setUi((previous) => ({
            ...previous,
            approvals: {},
            questions: {},
            subagentLogs: {},
            setupLogs: [],
            streamingId: null,
            run: {
              ...IDLE_RUN,
              status: 'running',
              errorAttempt: previous.run.errorAttempt,
              pendingUserIndex: baseSteerCount,
              pendingAnchorId: steerEvidence.anchorId,
              pendingPriorOccurrences: steerEvidence.priorOccurrences,
              pendingPriorEvidenceIds: steerEvidence.priorEvidenceIds,
              pendingPriorServerOccurrences: steerEvidence.priorServerOccurrences,
              pendingPriorLocalPrompts: steerEvidence.priorLocalPrompts,
              submissionId: submissionId ?? null,
            },
          }));
          const controller = new AbortController();
          replaceStreamController(controller);
          steerStreamStarted = true;
          try {
            await consumeSse(
              response,
              (raw: unknown) => handleEvent(raw, steerMainSeq, sessionId),
              controller.signal,
            );
          } catch (streamError) {
            if ((streamError as Error).name !== 'AbortError') {
              showToast(
                streamError instanceof Error ? streamError.message : 'Failed to send the message.',
              );
            }
          } finally {
            clearStreamController(controller);
            const settled = await resyncAfterRun(sessionId, sendSeq);
            activateDeferredVerdicts(sessionId, sendSeq);
            const settledMessages = settled?.messages ?? null;
            const { started, completed } = takeRunProof(
              runProofRef.current,
              sessionId,
              steerMainSeq,
            );
            const persisted = submissionPersisted(
              started,
              completed,
              settledMessages,
              baseSteerCount,
              content,
              [],
              steerEvidence,
            );
            const owned = activeSessionRef.current === sessionId && sendSeqRef.current === sendSeq;
            // Prompt proof is not run settlement: while unsettled a
            // detached verdict watch owns this record; polling rejoins
            // the UI only while this send still owns the session.
            const unsettled = !completed && (settled === null || settled.status === 'running');
            if (unsettled) {
              if (submissionId) {
                watchDeferredVerdict(
                  sessionId,
                  submissionId,
                  content,
                  [],
                  (settledPersisted) =>
                    onForeignVerdict?.(sessionId, settledPersisted, submissionId),
                  steerEvidence,
                );
              }
              if (owned) {
                setUi((previous) => ({
                  ...previous,
                  run: { ...previous.run, awaitingVerdict: true },
                }));
                startRunPolling(sessionId);
              }
            }
            let settledByCallback = false;
            if (submissionId && !unsettled) {
              settledByCallback = onForeignVerdict?.(sessionId, persisted, submissionId) ?? false;
            }
            if (!persisted && !unsettled) {
              removeOptimistic();
              if (!settledByCallback) onSteerFailed(sessionId, content);
            }
          }
        } else {
          const body = (await response.json().catch(() => null)) as { queued?: boolean } | null;
          // Queued only means accepted into the registry: delivery at
          // the next turn boundary (or the finish sweep's leftover
          // append) still has to persist it, and that append can fail.
          // Defer the verdict to the detached watch like ambiguous
          // acceptance, so a failed persistence restores the steer
          // text instead of settling it away on the queue ack alone.
          // The watch stays dormant while this run's stream is healthy:
          // no verdict can settle before the run ends, and the stream
          // finalizer activates it then instead of polling beside it.
          if (body?.queued === true && submissionId) {
            watchDeferredVerdict(
              sessionId,
              submissionId,
              content,
              [],
              (persisted) => onForeignVerdict?.(sessionId, persisted, submissionId),
              steerEvidence,
              { dormant: true, streamGeneration: steerGeneration },
            );
          }
        }
      } catch (error) {
        if ((error as Error).name === 'AbortError') {
          // Stop aborted this still-unaccepted request (or a newer steer
          // superseded it). Acceptance is ambiguous: verdict-wait, not
          // an immediate restore that can duplicate a queued steer.
          await settleAmbiguous();
          return;
        }
        showToast(error instanceof Error ? error.message : 'Failed to send the message.');
        // A transport failure after acceptance looks like one before it:
        // ambiguous-acceptance handling, never an instant restore. A
        // received HTTP refusal above is definitive and settles at once.
        if (!steerStreamStarted && !(error as { definitive?: boolean }).definitive) {
          await settleAmbiguous();
        } else if (!steerStreamStarted) {
          removeOptimistic();
          const settledById = submissionId
            ? (onForeignVerdict?.(sessionId, false, submissionId) ?? false)
            : false;
          if (!settledById) onSteerFailed(sessionId, content);
        } else {
          await resyncAfterRun(sessionId, steerGeneration, false).catch(() => undefined);
        }
      } finally {
        if (steerControllerRef.current === steerController) {
          steerControllerRef.current = null;
        }
      }
    },
    [
      activateDeferredVerdicts,
      activeSessionRef,
      clearRunPolling,
      handleEvent,
      messageCountRef,
      messagesRef,
      clearStreamController,
      onForeignVerdict,
      clearStreamIntake,
      pendingRevisionRef,
      onSteerFailed,
      replaceStreamController,
      resyncAfterRun,
      runProofRef,
      sendSeqRef,
      sessionId,
      setUi,
      showToast,
      startRunPolling,
      watchDeferredVerdict,
    ],
  );

  return { steer, abortSteer };
}
