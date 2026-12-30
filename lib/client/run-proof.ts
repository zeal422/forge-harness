import type { AgentEvent } from '@/lib/agent/types';

/**
 * Records persistence proof for a stream event against the send sequence
 * that owns it: run_started proves the prompt persisted, a non-error
 * run_completed proves the run settled. Keyed by sequence so an older
 * finalizer cannot consume a newer send's proof.
 */
export interface RunProofMaps {
  seqs: Map<string, number>;
  /** Keys are `${sessionId}#${sendSeq}` so one send cannot overwrite another's proof. */
  started: Set<string>;
  completed: Set<string>;
}

function proofKey(sessionId: string, seq: number): string {
  return `${sessionId}#${seq}`;
}

export function emptyRunProofMaps(): RunProofMaps {
  return { seqs: new Map(), started: new Set(), completed: new Set() };
}

export function markRunProof(
  event: AgentEvent,
  proof: RunProofMaps,
  activeSessionId: string | null,
  expectedSeq?: number,
): void {
  if (event.type === 'run_started') {
    const seq = proof.seqs.get(event.sessionId);
    if (seq !== undefined && (expectedSeq === undefined || seq === expectedSeq)) {
      proof.started.add(proofKey(event.sessionId, seq));
    }
  }
  if (event.type === 'run_completed' && event.status !== 'error' && activeSessionId) {
    const seq = proof.seqs.get(activeSessionId);
    if (seq !== undefined && (expectedSeq === undefined || seq === expectedSeq)) {
      // An aborted completion proves persistence only when the prompt
      // was appended (run_started seen): an abort during setup emits
      // run_completed(aborted) with nothing persisted.
      if (event.status !== 'aborted' || proof.started.has(proofKey(activeSessionId, seq))) {
        proof.completed.add(proofKey(activeSessionId, seq));
      }
    }
  }
}

/** Reads and clears the proof entries owned by one send sequence. */
export function takeRunProof(
  proof: RunProofMaps,
  sessionId: string,
  seq: number,
): { started: boolean; completed: boolean } {
  const key = proofKey(sessionId, seq);
  const started = proof.started.delete(key);
  const completed = proof.completed.delete(key);
  return { started, completed };
}
