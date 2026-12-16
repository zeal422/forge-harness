'use client';

import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import type { AgentEvent } from '@/lib/agent/types';
import {
  applyStreamEvent,
  emptyRunProofMaps,
  type RunProofMaps,
  type RunUiState,
} from '@/lib/client/run-events';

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
}: {
  sessionId: string | null;
  activeSessionRef: MutableRefObject<string | null>;
  abortStream: () => void;
  setUi: (updater: (previous: RunUiState) => RunUiState) => void;
  showToast: (message: string) => void;
}) {
  const runProofRef = useRef<RunProofMaps>(emptyRunProofMaps());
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
      applyStreamEvent(
        raw as AgentEvent,
        runProofRef.current,
        activeSessionRef.current,
        setUi,
        showToast,
        expectedSeq,
      );
    },
    [activeSessionRef, setUi, showToast],
  );
  // Switching sessions cancels the previous session's stream outright.
  const prevStreamSessionRef = useRef(sessionId);
  useEffect(() => {
    if (prevStreamSessionRef.current === sessionId) return;
    const previous = prevStreamSessionRef.current;
    prevStreamSessionRef.current = sessionId;
    if (previous !== null) abortStream();
  }, [abortStream, sessionId]);
  return { runProofRef, handleEvent, runStartedFor };
}
