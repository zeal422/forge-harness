import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BackgroundTaskQueue,
  combineAbortSignals,
  deliverLateBackgroundResults,
  MAX_BACKGROUND_SUBAGENTS,
} from '@/lib/agent/background';

describe('BackgroundTaskQueue', () => {
  it('reports started tasks and delivers their results through drainFinished', async () => {
    const queue = new BackgroundTaskQueue();
    expect(queue.start('quick', async () => 'RESULT')).toBe(true);
    expect(queue.size).toBe(1);
    // Let the microtask queue settle.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const finished = await queue.drainFinished();
    expect(finished).toEqual([{ description: 'quick', ok: true, result: 'RESULT' }]);
    expect(queue.size).toBe(0);
  });

  it('does not block on tasks that are still running', async () => {
    const queue = new BackgroundTaskQueue();
    let release: (value: string) => void = () => {};
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    queue.start('slow', () => gate);
    const finished = await queue.drainFinished();
    expect(finished).toEqual([]);
    expect(queue.size).toBe(1);
    release('finally');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await queue.drainFinished()).toEqual([
      { description: 'slow', ok: true, result: 'finally' },
    ]);
  });

  it('captures failures as ok:false results', async () => {
    const queue = new BackgroundTaskQueue();
    queue.start('doomed', async () => {
      throw new Error('it exploded');
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await queue.drainFinished()).toEqual([
      { description: 'doomed', ok: false, result: 'it exploded' },
    ]);
  });

  it('normalizes empty results and non-Error throws', async () => {
    const queue = new BackgroundTaskQueue();
    queue.start('silent', async () => '');
    queue.start('string bomb', async () => {
      throw 'just a string';
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const finished = await queue.drainFinished();
    expect(finished).toContainEqual({
      description: 'silent',
      ok: true,
      result: '(no output)',
    });
    expect(finished).toContainEqual({
      description: 'string bomb',
      ok: false,
      result: 'just a string',
    });
  });

  it('reports nullish rejections as Unknown error', async () => {
    const queue = new BackgroundTaskQueue();
    queue.start('null bomb', () => Promise.reject(null));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await queue.drainFinished()).toEqual([
      { description: 'null bomb', ok: false, result: 'Unknown error' },
    ]);
  });

  it('enforces the concurrency limit', async () => {
    const queue = new BackgroundTaskQueue();
    for (let i = 0; i < MAX_BACKGROUND_SUBAGENTS; i += 1) {
      expect(queue.start(`task-${i}`, () => new Promise<string>(() => {}))).toBe(true);
    }
    expect(queue.start('one too many', async () => 'x')).toBe(false);
    expect(queue.size).toBe(MAX_BACKGROUND_SUBAGENTS);
  });

  it('waitAll returns settled and settling tasks within the timeout', async () => {
    const queue = new BackgroundTaskQueue();
    queue.start('fast', async () => 'now');
    queue.start('late', () => new Promise<string>(() => {}));
    const results = await queue.waitAll(50);
    expect(results).toEqual([{ description: 'fast', ok: true, result: 'now' }]);
    expect(queue.size).toBe(1);
  });

  it('waitAll with no tasks returns immediately', async () => {
    const queue = new BackgroundTaskQueue();
    expect(await queue.waitAll(10)).toEqual([]);
  });

  it('cancelAll aborts the signal handed to running tasks', async () => {
    const queue = new BackgroundTaskQueue();
    let seenSignal: AbortSignal | undefined;
    queue.start('long task', (signal) => {
      seenSignal = signal;
      return new Promise<string>((resolve) => {
        signal.addEventListener('abort', () => resolve('stopped'), { once: true });
      });
    });
    expect(queue.pendingDescriptions).toEqual(['long task']);
    queue.cancelAll();
    expect(seenSignal?.aborted).toBe(true);
    const results = await queue.waitAll(1000);
    expect(results).toEqual([{ description: 'long task', ok: true, result: 'stopped' }]);
    expect(queue.size).toBe(0);
    expect(queue.pendingDescriptions).toEqual([]);
  });
});

describe('deliverLateBackgroundResults cancel grace', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('preserves output settled during the cancel grace, labelled cancelled', async () => {
    vi.useFakeTimers();
    const queue = new BackgroundTaskQueue();
    queue.start(
      'slow task',
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => resolve('partial findings'), { once: true });
        }),
    );
    const appended: string[] = [];
    const promise = deliverLateBackgroundResults({
      tasks: queue,
      sessionId: 's1',
      signal: new AbortController().signal,
      secrets: () => [],
      appendUserMessage: (content) => appended.push(content),
      emit: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(31_000);
    await promise;
    expect(appended).toHaveLength(1);
    expect(appended[0]).toContain('[Background subagent failed] slow task');
    expect(appended[0]).toContain('Cancelled after exceeding the post-run grace period');
    expect(appended[0]).toContain('partial findings');
  });

  it('notes tasks still pending after the cancel grace expires', async () => {
    vi.useFakeTimers();
    const queue = new BackgroundTaskQueue();
    queue.start('stuck task', () => new Promise<string>(() => {}));
    const appended: string[] = [];
    const promise = deliverLateBackgroundResults({
      tasks: queue,
      sessionId: 's1',
      signal: new AbortController().signal,
      secrets: () => [],
      appendUserMessage: (content) => appended.push(content),
      emit: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(36_000);
    await promise;
    expect(appended).toHaveLength(1);
    expect(appended[0]).toContain('[Background subagent failed] stuck task');
    expect(appended[0]).toContain('Cancelled: still running 30 seconds');
  });

  it('preserves failure output from a task settled during the cancel grace', async () => {
    vi.useFakeTimers();
    const queue = new BackgroundTaskQueue();
    queue.start(
      'failing task',
      (signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('real failure detail')), {
            once: true,
          });
        }),
    );
    const appended: string[] = [];
    const promise = deliverLateBackgroundResults({
      tasks: queue,
      sessionId: 's1',
      signal: new AbortController().signal,
      secrets: () => [],
      appendUserMessage: (content) => appended.push(content),
      emit: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(31_000);
    await promise;
    expect(appended).toHaveLength(1);
    expect(appended[0]).toContain('[Background subagent failed] failing task');
    expect(appended[0]).toContain('real failure detail');
    expect(appended[0]).not.toContain('Cancelled: still running 30 seconds');
  });

  it('delivers duplicate-description tasks by record, not by name', async () => {
    vi.useFakeTimers();
    const queue = new BackgroundTaskQueue();
    queue.start(
      'dup',
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => resolve('partial findings'), { once: true });
        }),
    );
    queue.start('dup', () => new Promise<string>(() => {}));
    const appended: string[] = [];
    const promise = deliverLateBackgroundResults({
      tasks: queue,
      sessionId: 's1',
      signal: new AbortController().signal,
      secrets: () => [],
      appendUserMessage: (content) => appended.push(content),
      emit: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(36_000);
    await promise;
    expect(appended).toHaveLength(2);
    expect(appended[0]).toContain('[Background subagent failed] dup');
    expect(appended[0]).toContain('partial findings');
    expect(appended[1]).toContain('[Background subagent failed] dup');
    expect(appended[1]).toContain('Cancelled: still running 30 seconds');
    expect(appended[1]).not.toContain('partial findings');
  });

  it('keeps delivering after an emit throws', async () => {
    vi.useFakeTimers();
    const queue = new BackgroundTaskQueue();
    queue.start('one', async () => 'first done');
    queue.start('two', async () => 'second done');
    const appended: string[] = [];
    let emitCalls = 0;
    await deliverLateBackgroundResults({
      tasks: queue,
      sessionId: 's1',
      signal: new AbortController().signal,
      secrets: () => [],
      appendUserMessage: (content) => appended.push(content),
      emit: () => {
        emitCalls += 1;
        if (emitCalls === 1) throw new Error('client gone');
      },
    });
    expect(appended).toHaveLength(2);
    expect(emitCalls).toBe(2);
  });
});

describe('combineAbortSignals fallback', () => {
  it('combines manually when AbortSignal.any is unavailable', () => {
    const original = (AbortSignal as unknown as { any?: unknown }).any;
    try {
      (AbortSignal as unknown as { any?: unknown }).any = undefined;
      const first = new AbortController();
      const second = new AbortController();
      const combined = combineAbortSignals([first.signal, second.signal]);
      expect(combined.aborted).toBe(false);
      second.abort();
      expect(combined.aborted).toBe(true);
      const already = new AbortController();
      already.abort();
      expect(combineAbortSignals([already.signal]).aborted).toBe(true);
      expect(combineAbortSignals([]).aborted).toBe(false);
    } finally {
      (AbortSignal as unknown as { any?: unknown }).any = original;
    }
  });
});

describe('waitAll with an abort signal', () => {
  it('collects tasks that settle after the abort', async () => {
    const queue = new BackgroundTaskQueue();
    const controller = new AbortController();
    let release: (value: string) => void = () => {};
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    queue.start('abortable', () => gate);
    const waiting = queue.waitAll(5000, controller.signal);
    // The abort path does not reject the queue; results arrive when settled.
    controller.abort();
    release('settled after abort');
    const results = await waiting;
    expect(results).toEqual([
      { description: 'abortable', ok: true, result: 'settled after abort' },
    ]);
    expect(queue.size).toBe(0);
  });
});
