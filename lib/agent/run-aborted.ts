import type { AgentEvent } from './types';
import type { RunResult } from './run-types';

/** Zero-stat result for a claimed run aborted before loop entry. */
export function abortedRunResult(runId: string): RunResult {
  return {
    runId,
    status: 'aborted',
    finalText: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    toolCalls: 0,
    turns: 0,
    durationMs: 0,
    costUsd: 0,
  };
}

/**
 * The single terminal event for that exit. The caller still runs claim
 * cleanup afterwards, so a gone client must not block it here.
 */
export function emitAbortedRunCompleted(emit: (event: AgentEvent) => void): void {
  try {
    emit({
      type: 'run_completed',
      status: 'aborted',
      stats: {
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        toolCalls: 0,
        turns: 0,
        durationMs: 0,
        costUsd: 0,
      },
    });
  } catch {
    // The client may be gone; the caller cleanup below still runs.
  }
}
