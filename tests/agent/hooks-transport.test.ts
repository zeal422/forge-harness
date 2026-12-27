import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { firePreToolUseHooks, type FetchImpl } from '@/lib/agent/hooks';

const signal = new AbortController().signal;
const payload = { callId: 'c1', tool: 'bash', args: { command: 'ls' } };

describe('hook read timeout cancellation', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function hangingBody(onCancel: () => void): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => undefined);
      },
      cancel: onCancel,
    });
  }

  it('cancels the reader when a read times out unfinished', async () => {
    let cancelCalled = false;
    const fetchImpl: FetchImpl = async () =>
      new Response(
        hangingBody(() => {
          cancelCalled = true;
        }),
        { status: 200 },
      );
    vi.useFakeTimers();
    const verdictPromise = firePreToolUseHooks(['http://hook.test/a'], payload, {
      signal,
      fetchImpl,
    });
    await vi.advanceTimersByTimeAsync(5_100);
    await expect(verdictPromise).resolves.toEqual({ blocked: false });
    expect(cancelCalled).toBe(true);
  });

  it('does not delay or leak when cancellation rejects after a timed-out read', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    let cancelCalled = false;
    const fetchImpl: FetchImpl = async () =>
      new Response(
        hangingBody(() => {
          cancelCalled = true;
          return Promise.reject(new Error('cancel failed'));
        }),
        { status: 200 },
      );
    vi.useFakeTimers();
    try {
      const verdictPromise = firePreToolUseHooks(['http://hook.test/a'], payload, {
        signal,
        fetchImpl,
      });
      await vi.advanceTimersByTimeAsync(5_100);
      await expect(verdictPromise).resolves.toEqual({ blocked: false });
      expect(cancelCalled).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('does not wait on a hanging cancellation after a timed-out read', async () => {
    let cancelCalled = false;
    const fetchImpl: FetchImpl = async () =>
      new Response(
        hangingBody(() => {
          cancelCalled = true;
          return new Promise<void>(() => undefined);
        }),
        { status: 200 },
      );
    vi.useFakeTimers();
    const verdictPromise = firePreToolUseHooks(['http://hook.test/a'], payload, {
      signal,
      fetchImpl,
    });
    await vi.advanceTimersByTimeAsync(5_100);
    await expect(verdictPromise).resolves.toEqual({ blocked: false });
    expect(cancelCalled).toBe(true);
  });

  it('does not cancel a reader whose read completed', async () => {
    let cancelCalled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"decision":"allow"}'));
        controller.close();
      },
      cancel() {
        cancelCalled = true;
      },
    });
    const fetchImpl: FetchImpl = async () => new Response(body, { status: 200 });
    const verdict = await firePreToolUseHooks(['http://hook.test/a'], payload, {
      signal,
      fetchImpl,
    });
    expect(verdict).toEqual({ blocked: false });
    expect(cancelCalled).toBe(false);
  });
});

describe('hook transport socket pooling', () => {
  afterEach(() => {
    delete process.env.FORGE_HOOK_ALLOW_PRIVATE;
  });

  it('opens a separate connection for consecutive requests to the same host', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    let connections = 0;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    server.on('connection', () => {
      connections += 1;
    });
    await new Promise<void>((resolve) => server.listen(0, '::', resolve));
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/hook`;
    try {
      const first = await firePreToolUseHooks([url], payload, { signal });
      const second = await firePreToolUseHooks([url], payload, { signal });
      expect(first.blocked).toBe(false);
      expect(second.blocked).toBe(false);
      expect(connections).toBe(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
