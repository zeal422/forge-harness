/**
 * Background subagent tasks: the subagent tool can run detached, and
 * the parent loop injects each finished result into the conversation at the
 * next turn boundary, the same mechanism Claude Code uses for background
 * tasks, adapted to Forge's tool-result invariant (every tool_call gets a
 * synchronous tool result; the real outcome arrives as a user-role note).
 */
export interface FinishedSubagent {
  description: string;
  ok: boolean;
  result: string;
}

export const MAX_BACKGROUND_SUBAGENTS = 3;

export class BackgroundTaskQueue {
  private pending = new Map<number, Promise<FinishedSubagent>>();
  private nextKey = 1;

  /** Starts a detached run; false means the concurrency limit is reached. */
  start(description: string, run: () => Promise<string>): boolean {
    if (this.pending.size >= MAX_BACKGROUND_SUBAGENTS) return false;
    const key = this.nextKey++;
    const promise = run()
      .then((result) => ({ description, ok: true, result: result || '(no output)' }))
      .catch((error: unknown) => ({
        description,
        ok: false,
        result: error instanceof Error ? error.message : String(error ?? 'Unknown error'),
      }));
    this.pending.set(key, promise);
    return true;
  }

  get size(): number {
    return this.pending.size;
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
    for (const [key, promise] of [...this.pending]) {
      const value = await Promise.race([
        promise,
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
    const timeout = (ms: number) =>
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Background subagents did not finish in time.')), ms);
      });
    if (this.pending.size === 0) return results;
    try {
      await Promise.race([Promise.allSettled([...this.pending.values()]), timeout(timeoutMs)]);
    } catch {
      // Timed out; collect whatever settled and leave the rest to the signal.
    }
    if (signal?.aborted) {
      try {
        await Promise.race([Promise.allSettled([...this.pending.values()]), timeout(timeoutMs)]);
      } catch {
        // Still pending after abort grace; their promises resolve once the
        // shared signal tears the nested loop down. Report what we have.
      }
    }
    for (const [key, promise] of [...this.pending]) {
      const value = await Promise.race([
        promise,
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
