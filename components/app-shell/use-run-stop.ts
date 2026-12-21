'use client';

import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { apiFetch } from '@/lib/client/api';
import type { PermissionMode, SessionDetail } from '@/lib/types';
import type { RunUiState } from '@/lib/client/run-events';
import type { SessionPayload } from '@/lib/client/transcript';

/**
 * Stop action: bump the run generation synchronously so every in-flight
 * finalizer, steering response, and poll from the stopped send loses
 * ownership, abort the live streams via the owner's callback, then apply
 * the post-stop snapshot only while this stop still owns the screen. The
 * snapshot is also delivered to deferred watches and their stopped
 * generations activated, because a streamless (reloaded) session has no
 * finalizer left to settle queued steering. A snapshot still reporting
 * running restarts polling so the terminal transcript replaces the
 * partial one when the server finishes unwinding.
 */
export function useRunStop({
  sessionId,
  activeSessionRef,
  sendSeqRef,
  clearRunPolling,
  startRunPolling,
  activateDeferredVerdicts,
  deliverDetailToWatches,
  abortStream,
  clearStreamIntake,
  pendingRevisionRef,
  reconcileServerSession,
  getModeVersion,
  setSession,
  setUi,
}: {
  sessionId: string | null;
  activeSessionRef: MutableRefObject<string | null>;
  sendSeqRef: MutableRefObject<number>;
  clearRunPolling: () => void;
  startRunPolling: (id: string) => void;
  activateDeferredVerdicts: (id: string, streamGeneration?: number) => void;
  deliverDetailToWatches: (
    id: string,
    detail: SessionDetail,
    generations?: ReadonlySet<number>,
  ) => void;
  abortStream: () => void;
  clearStreamIntake: () => void;
  pendingRevisionRef: MutableRefObject<number>;
  reconcileServerSession: (
    sessionId: string,
    serverSession: SessionDetail,
    capturedVersion: number,
  ) => { session: SessionDetail; applied: boolean; presentedMode: PermissionMode };
  getModeVersion: (sessionId: string) => number;
  setSession: Dispatch<SetStateAction<SessionDetail | null>>;
  setUi: Dispatch<SetStateAction<RunUiState>>;
}) {
  return useCallback(async () => {
    if (!sessionId) return;
    const stoppedId = sessionId;
    // Captured before the bump: dormant queued-steer watches are tagged
    // with the generation of the run they queue behind.
    const stoppedGeneration = sendSeqRef.current;
    const stopGeneration = ++sendSeqRef.current;
    clearStreamIntake();
    pendingRevisionRef.current += 1;
    abortStream();
    clearRunPolling();
    try {
      await apiFetch(`/api/sessions/${sessionId}/abort`, { method: 'POST', body: '{}' });
      // Abort confirmed: the stopped generations are ending even if
      // the detail fetch below fails or ownership moves on. Activating
      // now (and marking them ended) keeps dormant watches settling on
      // the shared loop instead of depending on the visible poller.
      activateDeferredVerdicts(stoppedId, stoppedGeneration);
      activateDeferredVerdicts(stoppedId, stopGeneration);
      if (activeSessionRef.current === stoppedId && sendSeqRef.current === stopGeneration) {
        setUi((previous) => ({
          ...previous,
          // The abort POST landed: no message from the stopped send
          // may keep rendering as streaming from here on.
          streamingId: previous.run.status === 'running' ? null : previous.streamingId,
          run:
            previous.run.status === 'running'
              ? {
                  ...previous.run,
                  status: 'aborted',
                  error: undefined,
                  pendingUserIndex: null,
                  awaitingVerdict: false,
                }
              : previous.run,
        }));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      const capturedVersion = getModeVersion(stoppedId);
      const { session: detail } = await apiFetch<SessionPayload>(
        `/api/sessions/${encodeURIComponent(stoppedId)}`,
      );
      // A newer send after the stop delay owns the transcript now, so
      // screen writes are skipped. Session-scoped watch settlement for
      // the stopped generations still runs (scoped delivery cannot
      // touch a newer stream's watches), or a streamless dormant steer
      // would wait out the fallback after a switch or new send here.
      const stoppedGenerations = new Set([stoppedGeneration, stopGeneration]);
      if (activeSessionRef.current !== stoppedId || sendSeqRef.current !== stopGeneration) {
        deliverDetailToWatches(stoppedId, detail, stoppedGenerations);
        activateDeferredVerdicts(stoppedId, stoppedGeneration);
        activateDeferredVerdicts(stoppedId, stopGeneration);
        return;
      }
      const { session: displayed } = reconcileServerSession(stoppedId, detail, capturedVersion);
      setSession(displayed);
      setUi((previous) => ({
        ...previous,
        messages: displayed.messages,
        todos: displayed.todos,
        streamingId: null,
        approvals: {},
        questions: {},
      }));
      // With no local stream (reload recovery) no finalizer remains to
      // settle dormant queued-steer watches, and clearing the poller
      // above removed their deliveries. The generation check just
      // passed, so no newer stream owns this session: deliver this
      // snapshot now, and activate the stopped generations so a still
      // running snapshot keeps fetching instead of waiting for fallback.
      deliverDetailToWatches(stoppedId, displayed);
      activateDeferredVerdicts(stoppedId, stoppedGeneration);
      activateDeferredVerdicts(stoppedId, stopGeneration);
      if (displayed.status === 'running') {
        // The server is still unwinding (a provider stream or tool
        // call ignoring abort past the stop delay). Keep observing:
        // polling's aborted branch applies the eventual terminal
        // transcript without disturbing the aborted verdict.
        startRunPolling(stoppedId);
      }
    } catch {
      // Abort unconfirmed or the post-stop detail failed: resume
      // observation instead of freezing the UI in running while the
      // server run may still be going. Only while this stop still owns
      // the generation: a newer send's live stream must not gain a
      // second observer. Either way the stopped generations' watches
      // activate (and are recorded ended), so settlement never depends
      // on the visible poller surviving switches or permanent errors.
      activateDeferredVerdicts(stoppedId, stoppedGeneration);
      activateDeferredVerdicts(stoppedId, stopGeneration);
      if (activeSessionRef.current === stoppedId && sendSeqRef.current === stopGeneration) {
        startRunPolling(stoppedId);
      }
    }
  }, [
    abortStream,
    clearStreamIntake,
    getModeVersion,
    pendingRevisionRef,
    reconcileServerSession,
    activateDeferredVerdicts,
    activeSessionRef,
    clearRunPolling,
    deliverDetailToWatches,
    sendSeqRef,
    sessionId,
    setSession,
    setUi,
    startRunPolling,
  ]);
}
