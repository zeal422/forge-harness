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

describe('hook timeouts', () => {
  it('falls back to pass-through when a hook hangs past the timeout', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl: FetchImpl = () => new Promise<Response>(() => {});
      const verdictPromise = firePreToolUseHooks(['http://hook/slow'], payload, {
        signal,
        fetchImpl,
      });
      await vi.advanceTimersByTimeAsync(5_100);
      expect(await verdictPromise).toEqual({ blocked: false });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('streamed response cap', () => {
  it('cancels a rapidly oversized streamed body instead of buffering it', async () => {
    let pulls = 0;
    let cancelled = false;
    const encoder = new TextEncoder();
    const fetchImpl: FetchImpl = async () =>
      ({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            if (pulls > 1_000) {
              controller.close();
              return;
            }
            controller.enqueue(encoder.encode('x'.repeat(1_000)));
          },
          cancel() {
            cancelled = true;
          },
        }),
        text: async () => {
          throw new Error('streamed path must not call text()');
        },
      }) as unknown as Response;
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, { signal, fetchImpl });
    expect(verdict.blocked).toBe(false);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(200);
  });

  it('settles by timeout when an oversized stream cancel never settles', async () => {
    vi.useFakeTimers();
    try {
      const encoder = new TextEncoder();
      const fetchImpl: FetchImpl = async () =>
        ({
          ok: true,
          status: 200,
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(encoder.encode('x'.repeat(1_000)));
            },
            cancel() {
              return new Promise<void>(() => {});
            },
          }),
        }) as unknown as Response;
      const verdictPromise = firePreToolUseHooks(['http://hook/a'], payload, {
        signal,
        fetchImpl,
      });
      await vi.advanceTimersByTimeAsync(5_100);
      await expect(verdictPromise).resolves.toEqual({ blocked: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('decodes multibyte characters split across streamed chunks', async () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ decision: 'deny', reason: 'boom \u{1F600} done' }),
    );
    const splitAt = bytes.indexOf(0xf0) + 2;
    const fetchImpl: FetchImpl = async () =>
      ({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.slice(0, splitAt));
            controller.enqueue(bytes.slice(splitAt));
            controller.close();
          },
        }),
      }) as unknown as Response;
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, { signal, fetchImpl });
    expect(verdict).toEqual({ blocked: true, reason: 'boom \u{1F600} done' });
  });

  it('bounds a stalled streamed body by the hook timeout', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl: FetchImpl = async () =>
        ({
          ok: true,
          status: 200,
          body: new ReadableStream<Uint8Array>({ pull() {} }),
          text: async () => '{}',
        }) as unknown as Response;
      const verdictPromise = firePreToolUseHooks(['http://hook/a'], payload, {
        signal,
        fetchImpl,
      });
      await vi.advanceTimersByTimeAsync(5_100);
      await expect(verdictPromise).resolves.toEqual({ blocked: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a signal-ignoring text() body by the hook timeout', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl: FetchImpl = async () =>
        ({
          ok: true,
          status: 200,
          text: () => new Promise<string>(() => {}),
        }) as unknown as Response;
      const verdictPromise = firePreToolUseHooks(['http://hook/a'], payload, {
        signal,
        fetchImpl,
      });
      await vi.advanceTimersByTimeAsync(5_100);
      await expect(verdictPromise).resolves.toEqual({ blocked: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a body whose final decoder flush crosses the cap', async () => {
    const encoder = new TextEncoder();
    const head = encoder.encode('x'.repeat(100_000));
    const partial = encoder.encode('\u{1F600}').slice(0, 2);
    const fetchImpl: FetchImpl = async () =>
      ({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(head);
            controller.enqueue(partial);
            controller.close();
          },
        }),
      }) as unknown as Response;
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, { signal, fetchImpl });
    expect(verdict.blocked).toBe(false);
  });

  it('applies status when a fake response has neither body nor text', async () => {
    const fetchImpl: FetchImpl = async () => ({ ok: false, status: 503 }) as unknown as Response;
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, { signal, fetchImpl });
    expect(verdict.blocked).toBe(true);
    expect(verdict.reason).toContain('503');
  });

  it('keeps HTTP status handling when the streamed body is oversized', async () => {
    const encoder = new TextEncoder();
    const fetchImpl: FetchImpl = async () =>
      ({
        ok: false,
        status: 503,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('x'.repeat(200_000)));
            controller.close();
          },
        }),
      }) as unknown as Response;
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, { signal, fetchImpl });
    expect(verdict.blocked).toBe(true);
    expect(verdict.reason).toContain('503');
  });
});

describe('hook status preservation on unreadable bodies', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.FORGE_HOOK_ALLOW_PRIVATE;
  });

  function hangingBody(): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => undefined);
      },
    });
  }

  it('blocks on 503 when the streamed body stalls past the deadline', async () => {
    const fetchImpl: FetchImpl = async () => new Response(hangingBody(), { status: 503 });
    vi.useFakeTimers();
    const verdictPromise = firePreToolUseHooks(['http://hook.test/a'], payload, {
      signal,
      fetchImpl,
    });
    await vi.advanceTimersByTimeAsync(5_100);
    await expect(verdictPromise).resolves.toEqual({
      blocked: true,
      reason: 'Blocked by hook (status 503).',
    });
  });

  it('blocks on 503 when a text() body stalls past the deadline', async () => {
    const fetchImpl: FetchImpl = async () =>
      ({
        ok: false,
        status: 503,
        body: null,
        text: () => new Promise<string>(() => undefined),
      }) as unknown as Response;
    vi.useFakeTimers();
    const verdictPromise = firePreToolUseHooks(['http://hook.test/a'], payload, {
      signal,
      fetchImpl,
    });
    await vi.advanceTimersByTimeAsync(5_100);
    await expect(verdictPromise).resolves.toEqual({
      blocked: true,
      reason: 'Blocked by hook (status 503).',
    });
  });

  it('allows a 200 whose streamed body stalls past the deadline', async () => {
    const fetchImpl: FetchImpl = async () => new Response(hangingBody(), { status: 200 });
    vi.useFakeTimers();
    const verdictPromise = firePreToolUseHooks(['http://hook.test/a'], payload, {
      signal,
      fetchImpl,
    });
    await vi.advanceTimersByTimeAsync(5_100);
    await expect(verdictPromise).resolves.toEqual({ blocked: false });
  });

  it('blocks on 503 when the streamed body errors during read', async () => {
    const fetchImpl: FetchImpl = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error('read exploded'));
          },
        }),
        { status: 503 },
      );
    const verdict = await firePreToolUseHooks(['http://hook.test/a'], payload, {
      signal,
      fetchImpl,
    });
    expect(verdict).toEqual({ blocked: true, reason: 'Blocked by hook (status 503).' });
  });

  it('blocks on 503 when the encoding layers exceed the decode cap', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const server = http.createServer((_req, res) => {
      res
        .writeHead(503, {
          'content-type': 'application/json',
          'content-encoding': Array.from({ length: 100 }, () => 'gzip').join(', '),
        })
        .end('x');
    });
    await new Promise<void>((resolve) => server.listen(0, '::', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const verdict = await firePreToolUseHooks([`http://127.0.0.1:${port}/hook`], payload, {
        signal,
      });
      expect(verdict).toEqual({ blocked: true, reason: 'Blocked by hook (status 503).' });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('hook status on empty over-cap encoded bodies', () => {
  afterEach(() => {
    delete process.env.FORGE_HOOK_ALLOW_PRIVATE;
  });

  it('blocks on 503 when an over-cap encoding header arrives with an empty body', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const server = http.createServer((_req, res) => {
      res
        .writeHead(503, {
          'content-type': 'application/json',
          'content-encoding': Array.from({ length: 100 }, () => 'gzip').join(', '),
        })
        .end();
    });
    await new Promise<void>((resolve) => server.listen(0, '::', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const verdict = await firePreToolUseHooks([`http://127.0.0.1:${port}/hook`], payload, {
        signal,
      });
      expect(verdict).toEqual({ blocked: true, reason: 'Blocked by hook (status 503).' });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('hook redirect header carryover', () => {
  afterEach(() => {
    delete process.env.FORGE_HOOK_ALLOW_PRIVATE;
  });

  async function redirectServer(): Promise<{
    url: string;
    seen: Array<{ method: string; headers: http.IncomingHttpHeaders; body: string }>;
    close: () => Promise<void>;
  }> {
    const seen: Array<{ method: string; headers: http.IncomingHttpHeaders; body: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        if (req.url === '/r302') {
          res.writeHead(302, { location: '/dest' }).end();
        } else if (req.url === '/r307') {
          res.writeHead(307, { location: '/dest' }).end();
        } else {
          res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '::', resolve));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      seen,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    };
  }

  it('drops body headers when a 302 switches the hook request to GET', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const server = await redirectServer();
    try {
      const verdict = await firePreToolUseHooks([`${server.url}/r302`], payload, { signal });
      expect(verdict.blocked).toBe(false);
      expect(server.seen).toHaveLength(2);
      const redirected = server.seen[1]!;
      expect(redirected.method).toBe('GET');
      expect(redirected.body).toBe('');
      expect(redirected.headers['content-type']).toBeUndefined();
      expect(redirected.headers['content-length']).toBeUndefined();
      expect(redirected.headers['content-encoding']).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it('preserves POST, body, and headers across a 307 redirect', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const server = await redirectServer();
    try {
      const verdict = await firePreToolUseHooks([`${server.url}/r307`], payload, { signal });
      expect(verdict.blocked).toBe(false);
      expect(server.seen).toHaveLength(2);
      const redirected = server.seen[1]!;
      expect(redirected.method).toBe('POST');
      expect(redirected.headers['content-type']).toBe('application/json');
      expect(redirected.body).toContain('"event":"preToolUse"');
    } finally {
      await server.close();
    }
  });
});
