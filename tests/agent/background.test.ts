import { describe, expect, it } from 'vitest';
import { BackgroundTaskQueue, MAX_BACKGROUND_SUBAGENTS } from '@/lib/agent/background';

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
