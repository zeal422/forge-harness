import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BackgroundTaskQueue,
  backgroundSubagentStartLog,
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

  it('uses the bare cancelled note when a grace-settled task produced no output', async () => {
    vi.useFakeTimers();
    const queue = new BackgroundTaskQueue();
    queue.start(
      'empty task',
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => resolve('(no output)'), { once: true });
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
    expect(appended[0]).toContain('Cancelled: still running 30 seconds');
    expect(appended[0]).not.toContain('Partial output');
  });

  it('uses the bare cancelled note when a grace-settled failure has no detail', async () => {
    vi.useFakeTimers();
    const queue = new BackgroundTaskQueue();
    queue.start(
      'empty failure',
      (signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('')), { once: true });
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
    expect(appended[0]).toContain('Cancelled: still running 30 seconds');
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

describe('backgroundSubagentStartLog', () => {
  const secret = 'startlogsecretvalue99';

  it('keys the log by the real call id and redacts the description', () => {
    const log = backgroundSubagentStartLog({
      callId: 'tool-call-1',
      description: `research ${secret}`,
      secrets: [secret],
    });
    expect(log.callId).toBe('tool-call-1');
    expect(log.message).toContain('[redacted]');
    expect(JSON.stringify(log)).not.toContain(secret);
  });

  it('falls back to the redacted description when no call id is supplied', () => {
    const log = backgroundSubagentStartLog({
      description: `research ${secret}`,
      secrets: [secret],
    });
    expect(log.callId).not.toContain(secret);
    expect(log.callId).toContain('[redacted]');
    expect(log.message).toBe(`Background subagent started: ${log.callId}`);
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

describe('secret handling at background delivery boundaries', () => {
  it('forces a secrets refresh when delivering late background results', async () => {
    const secret = 'latebgsecretvalue1';
    const queue = new BackgroundTaskQueue();
    queue.start('done task', async () => `result ${secret}`);
    const appended: string[] = [];
    await deliverLateBackgroundResults({
      tasks: queue,
      sessionId: 's1',
      signal: new AbortController().signal,
      secrets: (force = false) => (force ? [secret] : []),
      appendUserMessage: (content) => appended.push(content),
      emit: () => undefined,
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]).not.toContain(secret);
    expect(appended[0]).toContain('[redacted]');
  });

  it('still delivers late results when the secrets getter throws', async () => {
    const queue = new BackgroundTaskQueue();
    queue.start('done task', async () => 'key sk-ant-api03-abcdefghij1234567890 done');
    const appended: string[] = [];
    await deliverLateBackgroundResults({
      tasks: queue,
      sessionId: 's1',
      signal: new AbortController().signal,
      secrets: () => {
        throw new Error('getter boom');
      },
      appendUserMessage: (content) => appended.push(content),
      emit: () => undefined,
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toContain('done task');
    expect(appended[0]).not.toContain('sk-ant-');
    expect(appended[0]).toContain('[redacted]');
  });

  it('retains observed secrets for later deliveries when the getter throws', async () => {
    const secret = 'latebgretainedsecret1';
    let calls = 0;
    const queue = new BackgroundTaskQueue();
    queue.start('one', async () => `first ${secret}`);
    queue.start('two', async () => `second ${secret}`);
    const appended: string[] = [];
    await deliverLateBackgroundResults({
      tasks: queue,
      sessionId: 's1',
      signal: new AbortController().signal,
      secrets: () => {
        calls += 1;
        if (calls > 1) throw new Error('getter boom');
        return [secret];
      },
      appendUserMessage: (content) => appended.push(content),
      emit: () => undefined,
    });
    expect(appended).toHaveLength(2);
    expect(appended[0]).not.toContain(secret);
    expect(appended[1]).not.toContain(secret);
    expect(appended[1]).toContain('[redacted]');
  });

  it('tolerates a non-array secrets return when delivering late results', async () => {
    const queue = new BackgroundTaskQueue();
    queue.start('done task', async () => 'findings sk-ant-api03-abcdefghij1234567890');
    const appended: string[] = [];
    await deliverLateBackgroundResults({
      tasks: queue,
      sessionId: 's1',
      signal: new AbortController().signal,
      secrets: (() => 42) as never,
      appendUserMessage: (content) => appended.push(content),
      emit: () => undefined,
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]).not.toContain('sk-ant-');
  });

  it('skips non-string secret entries when delivering late results', async () => {
    const secret = 'latebgsecretvalue2';
    const queue = new BackgroundTaskQueue();
    queue.start('done task', async () => `result ${secret}`);
    const appended: string[] = [];
    await deliverLateBackgroundResults({
      tasks: queue,
      sessionId: 's1',
      signal: new AbortController().signal,
      secrets: (() => [null, secret]) as never,
      appendUserMessage: (content) => appended.push(content),
      emit: () => undefined,
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]).not.toContain(secret);
  });

  it('forces a refresh and tolerates a throwing getter in collectTurnInputs', async () => {
    const { collectTurnInputs } = await import('@/lib/agent/run-setup');
    const secret = 'turninputsecret99';
    const queue = new BackgroundTaskQueue();
    queue.start('bg task', async () => `findings ${secret}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const forced = await collectTurnInputs(
      {
        sessionId: 's1',
        prompt: 'go',
        llm: { stream: async function* () {} } as never,
        model: 'test-model',
        permissionMode: 'auto',
        workspace: '/tmp',
        dataDir: '/tmp',
        signal: new AbortController().signal,
        emit: () => undefined,
        requestApproval: async () => ({ decision: 'allow' }) as never,
        askUser: async () => '',
        secrets: (force = false) => (force ? [secret] : []),
        backgroundSubagents: queue,
        drainQueuedMessages: () => [],
      },
      false,
    );
    expect(forced[0]!.content).not.toContain(secret);
    expect(forced[0]!.content).toContain('[redacted]');

    const queue2 = new BackgroundTaskQueue();
    queue2.start('bg task', async () => 'findings sk-ant-api03-abcdefghij1234567890');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const degraded = await collectTurnInputs(
      {
        sessionId: 's1',
        prompt: 'go',
        llm: { stream: async function* () {} } as never,
        model: 'test-model',
        permissionMode: 'auto',
        workspace: '/tmp',
        dataDir: '/tmp',
        signal: new AbortController().signal,
        emit: () => undefined,
        requestApproval: async () => ({ decision: 'allow' }) as never,
        askUser: async () => '',
        secrets: () => {
          throw new Error('getter boom');
        },
        backgroundSubagents: queue2,
        drainQueuedMessages: () => [],
      },
      false,
    );
    expect(degraded).toHaveLength(1);
    expect(degraded[0]!.content).not.toContain('sk-ant-');
    expect(degraded[0]!.content).toContain('[redacted]');

    const queue3 = new BackgroundTaskQueue();
    queue3.start('bg task', async () => 'findings sk-ant-api03-abcdefghij1234567890');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const nonArray = await collectTurnInputs(
      {
        sessionId: 's1',
        prompt: 'go',
        llm: { stream: async function* () {} } as never,
        model: 'test-model',
        permissionMode: 'auto',
        workspace: '/tmp',
        dataDir: '/tmp',
        signal: new AbortController().signal,
        emit: () => undefined,
        requestApproval: async () => ({ decision: 'allow' }) as never,
        askUser: async () => '',
        secrets: (() => 42) as never,
        backgroundSubagents: queue3,
        drainQueuedMessages: () => [],
      },
      false,
    );
    expect(nonArray).toHaveLength(1);
    expect(nonArray[0]!.content).not.toContain('sk-ant-');
  });

  it('retains turn-input secrets across calls for the same deps when the getter throws', async () => {
    const { collectTurnInputs } = await import('@/lib/agent/run-setup');
    const secret = 'turnretainedsecret9';
    let broken = false;
    const depsObj = {
      sessionId: 's1',
      prompt: 'go',
      llm: { stream: async function* () {} },
      model: 'test-model',
      permissionMode: 'auto',
      workspace: '/tmp',
      dataDir: '/tmp',
      signal: new AbortController().signal,
      emit: () => undefined,
      requestApproval: async () => ({ decision: 'allow' }),
      askUser: async () => '',
      secrets: (() => {
        if (broken) throw new Error('getter boom');
        return [null, secret];
      }) as never,
      drainQueuedMessages: () => [],
    } as never;
    const mutable = depsObj as unknown as { backgroundSubagents: unknown };

    const queue1 = new BackgroundTaskQueue();
    queue1.start('bg task', async () => `one ${secret}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    mutable.backgroundSubagents = queue1;
    const first = await collectTurnInputs(depsObj, false);
    expect(first[0]!.content).not.toContain(secret);

    broken = true;
    const queue2 = new BackgroundTaskQueue();
    queue2.start('bg task', async () => `two ${secret}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    mutable.backgroundSubagents = queue2;
    const second = await collectTurnInputs(depsObj, false);
    expect(second[0]!.content).not.toContain(secret);
    expect(second[0]!.content).toContain('[redacted]');
  });
});

describe('waitAll timer cleanup', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('leaves no timers after a fast-settling task resolves waitAll', async () => {
    vi.useFakeTimers();
    const queue = new BackgroundTaskQueue();
    queue.start('fast', async () => 'now');
    const waiting = queue.waitAll(5_000);
    await vi.advanceTimersByTimeAsync(0);
    await expect(waiting).resolves.toEqual([{ description: 'fast', ok: true, result: 'now' }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timers after the wait times out', async () => {
    vi.useFakeTimers();
    const queue = new BackgroundTaskQueue();
    queue.start('stuck', () => new Promise<string>(() => {}));
    const waiting = queue.waitAll(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(waiting).resolves.toEqual([]);
    expect(queue.size).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timers after the abort-grace wait settles with two advances', async () => {
    vi.useFakeTimers();
    const queue = new BackgroundTaskQueue();
    queue.start('stuck', () => new Promise<string>(() => {}));
    const controller = new AbortController();
    controller.abort();
    const waiting = queue.waitAll(1_000, controller.signal);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(waiting).resolves.toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
