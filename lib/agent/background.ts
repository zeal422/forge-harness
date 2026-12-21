/**
 * Background subagent tasks: the subagent tool can run detached, and
 * the parent loop injects each finished result into the conversation at the
 * next turn boundary, the same mechanism Claude Code uses for background
 * tasks, adapted to Forge's tool-result invariant (every tool_call gets a
 * synchronous tool result; the real outcome arrives as a user-role note).
 */
import { redactText } from '../security/redact';
import type { AgentEvent } from './types';

export interface FinishedSubagent {
  description: string;
  ok: boolean;
  result: string;
}

export const MAX_BACKGROUND_SUBAGENTS = 3;

interface PendingBackgroundTask {
  promise: Promise<FinishedSubagent>;
  controller: AbortController;
  description: string;
}

export class BackgroundTaskQueue {
  private pending = new Map<number, PendingBackgroundTask>();
  private nextKey = 1;

  /** Starts a detached run; false means the concurrency limit is reached. */
  start(description: string, run: (signal: AbortSignal) => Promise<string>): boolean {
    if (this.pending.size >= MAX_BACKGROUND_SUBAGENTS) return false;
    const key = this.nextKey++;
    const controller = new AbortController();
    const promise = run(controller.signal)
      .then((result) => ({ description, ok: true, result: result || '(no output)' }))
      .catch((error: unknown) => ({
        description,
        ok: false,
        result: error instanceof Error ? error.message : String(error ?? 'Unknown error'),
      }));
    this.pending.set(key, { promise, controller, description });
    return true;
  }

  get size(): number {
    return this.pending.size;
  }

  /** Descriptions of tasks still running, in start order. */
  get pendingDescriptions(): string[] {
    return [...this.pending.values()].map((task) => task.description);
  }

  /** Aborts every running task's signal; each loop settles at its next await. */
  cancelAll(): void {
    for (const task of this.pending.values()) task.controller.abort();
  }

  /** Sentinel for polling: distinguishes "not settled yet" from a real result. */
  private static readonly STILL_RUNNING: unique symbol = Symbol('still-running');

  /**
   * Removes and returns every task that already settled. Never blocks on
   * running work: each pending task races against an already-resolved
   * sentinel, and a settled task registered first wins the race.
   */
  async drainFinished(): Promise<FinishedSubagent[]> {
    const finished: FinishedSubagent[] = [];
    for (const [key, task] of [...this.pending]) {
      const value = await Promise.race([
        task.promise,
        Promise.resolve<typeof BackgroundTaskQueue.STILL_RUNNING | FinishedSubagent>(
          BackgroundTaskQueue.STILL_RUNNING,
        ),
      ]);
      if (value !== BackgroundTaskQueue.STILL_RUNNING) {
        finished.push(value);
        this.pending.delete(key);
      }
    }
    return finished;
  }

  /** Waits for everything to settle (bounded), returning all results. */
  async waitAll(timeoutMs: number, signal?: AbortSignal): Promise<FinishedSubagent[]> {
    const results: FinishedSubagent[] = [];
    // Each race owns its timer handle and clears it in `finally`, so a
    // settled race never leaves a stray timer holding the process alive
    // until the full timeout expires.
    const timeout = (ms: number) => {
      let handle: NodeJS.Timeout | undefined;
      const promise = new Promise<never>((_, reject) => {
        handle = setTimeout(
          () => reject(new Error('Background subagents did not finish in time.')),
          ms,
        );
      });
      return { promise, clear: () => clearTimeout(handle) };
    };
    if (this.pending.size === 0) return results;
    const first = timeout(timeoutMs);
    try {
      await Promise.race([
        Promise.allSettled([...this.pending.values()].map((task) => task.promise)),
        first.promise,
      ]);
    } catch {
      // Timed out; collect whatever settled and leave the rest pending for
      // the caller to cancel or keep waiting on.
    } finally {
      first.clear();
    }
    if (signal?.aborted) {
      const second = timeout(timeoutMs);
      try {
        await Promise.race([
          Promise.allSettled([...this.pending.values()].map((task) => task.promise)),
          second.promise,
        ]);
      } catch {
        // Still pending after abort grace; their promises resolve once the
        // signals tear the nested loops down. Report what we have.
      } finally {
        second.clear();
      }
    }
    for (const [key, task] of [...this.pending]) {
      const value = await Promise.race([
        task.promise,
        Promise.resolve<typeof BackgroundTaskQueue.STILL_RUNNING | FinishedSubagent>(
          BackgroundTaskQueue.STILL_RUNNING,
        ),
      ]);
      if (value !== BackgroundTaskQueue.STILL_RUNNING) {
        results.push(value);
        this.pending.delete(key);
      }
    }
    return results;
  }
}

/**
 * Start-log payload for a detached subagent. The real tool call id keys
 * the log to its card; the redacted description is only a defensive
 * fallback for callers that cannot supply one.
 */
export function backgroundSubagentStartLog(input: {
  callId?: string;
  toolCallInstanceId?: string;
  description: string;
  secrets: ReadonlyArray<string>;
}): { callId: string; toolCallInstanceId?: string; message: string } {
  const redactedDescription = redactText(input.description, { secrets: input.secrets });
  return {
    callId: input.callId ?? redactedDescription,
    ...(input.toolCallInstanceId !== undefined
      ? { toolCallInstanceId: input.toolCallInstanceId }
      : {}),
    message: `Background subagent started: ${redactedDescription}`,
  };
}

/** First-abort-wins signal combination (manual fallback where AbortSignal.any is absent). */
export function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller.signal;
}

export function formatLateSubagentResult(task: FinishedSubagent): string {
  return task.ok
    ? `[Background subagent completed] ${task.description}\n\n${task.result.slice(0, 20_000)}`
    : `[Background subagent failed] ${task.description}\n\n${task.result.slice(0, 4_000)}`;
}

/**
 * Post-loop delivery of background results that outlived the parent turn:
 * each result is redacted, persisted as a user transcript message, then
 * emitted synthetically, all before the caller emits run_completed.
 * Tasks still running past the 30s grace on a healthy parent (signal not
 * aborted) are cancelled so nothing executes after the run releases the
 * session; output settled during the cancel grace is delivered labelled
 * cancelled with the partial text preserved.
 */
export async function deliverLateBackgroundResults(options: {
  tasks: BackgroundTaskQueue;
  sessionId: string;
  signal: AbortSignal;
  secrets: (force?: boolean) => ReadonlyArray<string>;
  appendUserMessage: (content: string) => void;
  emit: (event: AgentEvent) => void;
  /**
   * Runs when still-pending tasks are cancelled, before the grace wait:
   * the session runner disposes shared MCP servers there so an MCP call
   * stuck past its own request timeout cannot keep writing after the
   * session claim releases. Other operation classes already terminate
   * on the task signal well inside the grace (bash escalates to SIGKILL
   * after 500ms and its promise settles on process close; LLM and web
   * fetches abort with the signal; file tools are synchronous and
   * bounded), so disposal closes the one class that could outlive it.
   */
  onCancelPending?: () => void;
}): Promise<void> {
  const { tasks, sessionId, signal, secrets, appendUserMessage, emit, onCancelPending } = options;
  if (tasks.size === 0) return;
  // Observed values accumulate across deliveries in this call: a later
  // throwing or non-array lookup still masks with the retained union.
  const observedSecrets = new Set<string>();
  const deliver = (task: FinishedSubagent) => {
    // This lands verbatim in the persisted transcript, so it gets the
    // same redaction contract as a tool result before the store or UI
    // ever sees it. Forced refresh (delivery follows long waits), guarded
    // so a throwing getter degrades to shape redaction instead of
    // dropping the delivery.
    try {
      const raw = secrets(true);
      if (Array.isArray(raw)) {
        for (const value of raw) {
          if (typeof value === 'string') observedSecrets.add(value);
        }
      }
    } catch {
      // Fall through: the accumulated union below is the retained set.
    }
    const secretValues = [...observedSecrets];
    const safe = redactText(formatLateSubagentResult(task), { secrets: secretValues });
    try {
      appendUserMessage(safe);
    } catch (error) {
      console.error(
        `Failed to persist late background subagent result for session ${sessionId}:`,
        error,
      );
      return;
    }
    try {
      emit({ type: 'user_message', messageId: null, content: safe, synthetic: true });
    } catch (error) {
      // The result is persisted; a failed emit must not lose the rest.
      console.error(
        `Failed to emit late background subagent result for session ${sessionId}:`,
        error,
      );
    }
  };
  try {
    const late = await tasks.waitAll(30_000, signal);
    for (const task of late) deliver(task);
    if (tasks.size > 0 && !signal.aborted) {
      tasks.cancelAll();
      onCancelPending?.();
      const settled = await tasks.waitAll(5_000, signal);
      // Deliver each settled record itself, never keyed by description:
      // two tasks may share one, and collapsing by name would duplicate
      // one result and lose the other. Tasks settled during the grace
      // keep their real output, labelled cancelled with the partial text
      // inline, instead of a bare cancelled note.
      for (const task of settled) {
        const partial = !task.ok
          ? task.result
            ? `Cancelled after exceeding the post-run grace period. Failure:\n\n${task.result}`
            : 'Cancelled: still running 30 seconds after the parent run finished.'
          : task.result && task.result !== '(no output)'
            ? `Cancelled after exceeding the post-run grace period. Partial output:\n\n${task.result}`
            : 'Cancelled: still running 30 seconds after the parent run finished.';
        deliver({ description: task.description, ok: false, result: partial });
      }
      // Whatever is still pending after the grace gets the bare note.
      for (const description of tasks.pendingDescriptions) {
        deliver({
          description,
          ok: false,
          result: 'Cancelled: still running 30 seconds after the parent run finished.',
        });
      }
    }
  } catch {
    // The abort signal fired; results die with the run.
  }
}
