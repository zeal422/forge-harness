'use client';

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { AgentEvent } from '@/lib/agent/types';
import {
  applyStreamEvent,
  emptyRunProofMaps,
  type RunProofMaps,
  type RunUiState,
} from '@/lib/client/run-events';
import { createStreamIntakeState, type StreamIntakeState } from '@/lib/client/run-event-redaction';

/** Owns the withheld-delta intake buffer; cleared at every transcript reset. */
export function useStreamIntakeState() {
  const [streamIntake] = useState(createStreamIntakeState);
  const clearStreamIntake = useCallback(() => {
    streamIntake.clear();
  }, [streamIntake]);
  return { streamIntake, clearStreamIntake };
}

/**
 * Stream event intake: per-send proof marking with ownership guards, plus
 * aborting the previous session's stream on switch. Split out of the run
 * stream hook so each file stays within budget.
 */
export function useStreamEvents({
  sessionId,
  activeSessionRef,
  abortStream,
  setUi,
  showToast,
  streamIntake: externalIntake,
  pendingRevisionRef,
}: {
  sessionId: string | null;
  activeSessionRef: MutableRefObject<string | null>;
  abortStream: () => void;
  setUi: (updater: (previous: RunUiState) => RunUiState) => void;
  showToast: (message: string) => void;
  streamIntake?: StreamIntakeState;
  pendingRevisionRef?: MutableRefObject<number>;
}) {
  const runProofRef = useRef<RunProofMaps>(emptyRunProofMaps());
  const [localIntake] = useState(createStreamIntakeState);
  const intake = externalIntake ?? localIntake;
  const clearStreamIntake = useCallback(() => {
    intake.clear();
  }, [intake]);
  const runStartedFor = useCallback((targetId: string) => {
    const seq = runProofRef.current.seqs.get(targetId);
    return seq !== undefined && runProofRef.current.started.has(`${targetId}#${seq}`);
  }, []);
  const handleEvent = useCallback(
    (raw: unknown, expectedSeq?: number, owningSessionId?: string) => {
      // Stale stream: its session was switched away from or superseded.
      // Discard before any state or proof mutation.
      if (owningSessionId && activeSessionRef.current !== owningSessionId) return;
      if (
        expectedSeq !== undefined &&
        owningSessionId &&
        runProofRef.current.seqs.get(owningSessionId) !== expectedSeq
      ) {
        return;
      }
      // Accepted pending-map mutations bump the revision synchronously so
      // any poll fetched before this event is stale on arrival. Stale
      // frames discarded above must not invalidate the current poll.
      const rawType = (raw as AgentEvent | null)?.type;
      if (
        rawType === 'approval_required' ||
        rawType === 'approval_resolved' ||
        rawType === 'question' ||
        rawType === 'question_answered'
      ) {
        if (pendingRevisionRef) pendingRevisionRef.current += 1;
      }
      applyStreamEvent(
        raw as AgentEvent,
        runProofRef.current,
        activeSessionRef.current,
        setUi,
        showToast,
        intake,
        expectedSeq,
      );
    },
    [activeSessionRef, intake, pendingRevisionRef, setUi, showToast],
  );
  // Switching sessions cancels the previous session's stream outright.
  const prevStreamSessionRef = useRef(sessionId);
  useEffect(() => {
    if (prevStreamSessionRef.current === sessionId) return;
    const previous = prevStreamSessionRef.current;
    prevStreamSessionRef.current = sessionId;
    if (previous !== null) {
      clearStreamIntake();
      abortStream();
    }
  }, [abortStream, clearStreamIntake, sessionId]);
  return { runProofRef, handleEvent, runStartedFor, clearStreamIntake };
}
