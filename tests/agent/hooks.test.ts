import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync, createBrotliCompress, createGzip, gzipSync } from 'node:zlib';
import {
  firePostToolUseHooks,
  firePreToolUseHooks,
  fireRunEndHooks,
  validateHookDestination,
  type FetchImpl,
} from '@/lib/agent/hooks';

function fetchJson(body: unknown, status = 200): FetchImpl {
  return async () =>
    ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    }) as Response;
}

const signal = new AbortController().signal;
const payload = { callId: 'c1', tool: 'bash', args: { command: 'ls' } };

async function startHookServer(
  handler: http.RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  // Dual-stack bind so both 127.0.0.1 and localhost (possibly ::1) reach it.
  await new Promise<void>((resolve) => server.listen(0, '::', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('firePreToolUseHooks', () => {
  it('passes when there are no hooks', async () => {
    const verdict = await firePreToolUseHooks([], payload, { signal });
    expect(verdict).toEqual({ blocked: false });
  });

  it('blocks on a deny decision body with the hook reason', async () => {
    const calls: string[] = [];
    const fetchImpl: FetchImpl = async (input) => {
      calls.push(String(input));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ decision: 'deny', reason: 'not on Fridays' }),
      } as Response;
    };
    const verdict = await firePreToolUseHooks(['http://hook/a', 'http://hook/b'], payload, {
      signal,
      fetchImpl,
    });
    expect(verdict.blocked).toBe(true);
    expect(verdict.reason).toBe('not on Fridays');
    expect(calls).toHaveLength(2);
  });

  it('blocks on a non-2xx status with the default reason', async () => {
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, {
      signal,
      fetchImpl: fetchJson({}, 503),
    });
    expect(verdict.blocked).toBe(true);
    expect(verdict.reason).toContain('503');
  });

  it('passes when hooks return plain 2xx bodies', async () => {
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, {
      signal,
      fetchImpl: fetchJson({ decision: 'allow' }),
    });
    expect(verdict.blocked).toBe(false);
  });

  it('treats unreachable hooks as pass-through', async () => {
    const fetchImpl: FetchImpl = async () => {
      throw new Error('connection refused');
    };
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, { signal, fetchImpl });
    expect(verdict.blocked).toBe(false);
  });

  it('treats array hook bodies as pass-through', async () => {
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, {
      signal,
      fetchImpl: fetchJson(['deny', 'sneaky']),
    });
    expect(verdict.blocked).toBe(false);
  });

  it('uses the default reason when a deny body has no usable reason', async () => {
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, {
      signal,
      fetchImpl: fetchJson({ decision: 'deny', reason: 42 }),
    });
    expect(verdict.blocked).toBe(true);
    expect(verdict.reason).toContain('200');
  });

  it('ignores malformed hook bodies', async () => {
    const fetchImpl: FetchImpl = async () =>
      ({
        ok: true,
        status: 200,
        text: async () => '<html>not json</html>',
      }) as Response;
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, { signal, fetchImpl });
    expect(verdict.blocked).toBe(false);
  });

  it('includes the payload and event name in the request body', async () => {
    let captured: unknown = null;
    const fetchImpl: FetchImpl = async (_input, init) => {
      captured = JSON.parse(String(init?.body));
      return { ok: true, status: 200, text: async () => '{}' } as Response;
    };
    await firePreToolUseHooks(['http://hook/a'], payload, {
      signal,
      fetchImpl,
      runId: 'r1',
      sessionId: 's1',
    });
    expect(captured).toMatchObject({
      event: 'preToolUse',
      runId: 'r1',
      sessionId: 's1',
      callId: 'c1',
      tool: 'bash',
      args: { command: 'ls' },
    });
  });
});

describe('response transport failures', () => {
  it('treats a broken response body as pass-through', async () => {
    const fetchImpl: FetchImpl = async () => {
      return {
        ok: true,
        status: 200,
        text: async () => {
          throw new Error('socket destroyed mid-body');
        },
      } as unknown as Response;
    };
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, { signal, fetchImpl });
    expect(verdict.blocked).toBe(false);
  });
});

describe('default pinned transport', () => {
  it('refuses private destinations by default without dialing', async () => {
    const previous = process.env.FORGE_HOOK_ALLOW_PRIVATE;
    delete process.env.FORGE_HOOK_ALLOW_PRIVATE;
    try {
      // Loopback is refused before any dial (no real transport exercised).
      const verdict = await firePreToolUseHooks(['http://127.0.0.1:1/hook'], payload, { signal });
      expect(verdict.blocked).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.FORGE_HOOK_ALLOW_PRIVATE;
      else process.env.FORGE_HOOK_ALLOW_PRIVATE = previous;
    }
  });

  it('treats unreachable endpoints as pass-through over the real pinned transport', async () => {
    const previous = process.env.FORGE_HOOK_ALLOW_PRIVATE;
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const server = await startHookServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const closedUrl = `${server.url}/hook`;
    await server.close();
    try {
      const verdict = await firePreToolUseHooks([closedUrl], payload, { signal });
      expect(verdict.blocked).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.FORGE_HOOK_ALLOW_PRIVATE;
      else process.env.FORGE_HOOK_ALLOW_PRIVATE = previous;
    }
  });
});

describe('postToolUse and runEnd hooks', () => {
  it('fire, truncate output, and never throw on failures', async () => {
    const bodies: unknown[] = [];
    const fetchImpl: FetchImpl = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      throw new Error('hook blew up');
    };
    await expect(
      firePostToolUseHooks(
        ['http://hook/a'],
        { ...payload, status: 'success', output: 'x'.repeat(10_000), durationMs: 12 },
        { signal, fetchImpl },
      ),
    ).resolves.toBeUndefined();
    await expect(
      fireRunEndHooks(
        ['http://hook/b'],
        { status: 'completed', stats: { turns: 1 } },
        {
          signal,
          fetchImpl,
        },
      ),
    ).resolves.toBeUndefined();
    expect(bodies[0]).toMatchObject({ event: 'postToolUse', status: 'success' });
    expect((bodies[0] as { output: string }).output).toHaveLength(4000);
    expect(bodies[1]).toMatchObject({ event: 'runEnd', status: 'completed' });
  });

  it('skip network entirely when no urls are configured', async () => {
    let called = 0;
    const fetchImpl: FetchImpl = async () => {
      called += 1;
      throw new Error('should not be reached');
    };
    await firePostToolUseHooks([], payload as never, { signal, fetchImpl });
    await fireRunEndHooks([], { status: 'completed', stats: {} }, { signal, fetchImpl });
    expect(called).toBe(0);
  });

  it('forwards run and session identifiers when provided', async () => {
    const bodies: unknown[] = [];
    const fetchImpl: FetchImpl = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return { ok: true, status: 200, text: async () => '{}' } as Response;
    };
    await firePostToolUseHooks(
      ['http://hook/a'],
      { ...payload, status: 'success', output: '', durationMs: 1 },
      { signal, fetchImpl, runId: 'run-1', sessionId: 'sess-1' },
    );
    await fireRunEndHooks(
      ['http://hook/b'],
      { status: 'completed', stats: {} },
      { signal, fetchImpl, runId: 'run-1', sessionId: 'sess-1' },
    );
    expect(bodies[0]).toMatchObject({ runId: 'run-1', sessionId: 'sess-1' });
    expect(bodies[1]).toMatchObject({ runId: 'run-1', sessionId: 'sess-1' });
  });
});

describe('hook response edge cases', () => {
  it('ignores oversized response bodies', async () => {
    const fetchImpl: FetchImpl = async () =>
      ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ decision: 'deny', reason: 'x'.repeat(150_000) }),
      }) as Response;
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, { signal, fetchImpl });
    expect(verdict.blocked).toBe(false);
  });

  it('truncates overlong deny reasons', async () => {
    const fetchImpl: FetchImpl = async () =>
      ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ decision: 'deny', reason: 'r'.repeat(900) }),
      }) as Response;
    const verdict = await firePreToolUseHooks(['http://hook/a'], payload, { signal, fetchImpl });
    expect(verdict.blocked).toBe(true);
    expect(verdict.reason?.length).toBeLessThanOrEqual(500);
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

describe('hook destination policy', () => {
  const previousAllowPrivate = process.env.FORGE_HOOK_ALLOW_PRIVATE;
  afterEach(() => {
    if (previousAllowPrivate === undefined) delete process.env.FORGE_HOOK_ALLOW_PRIVATE;
    else process.env.FORGE_HOOK_ALLOW_PRIVATE = previousAllowPrivate;
  });

  it('never calls an injected fetch for a metadata literal without opt-in', async () => {
    delete process.env.FORGE_HOOK_ALLOW_PRIVATE;
    const fetchImpl = vi.fn(fetchJson({ decision: 'deny' }));
    const verdict = await firePreToolUseHooks(
      ['http://169.254.169.254/latest/meta-data/'],
      payload,
      { signal, fetchImpl },
    );
    expect(verdict.blocked).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('allows a private literal with the operator opt-in', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const fetchImpl = vi.fn(fetchJson({ decision: 'deny', reason: 'opted in' }));
    const verdict = await firePreToolUseHooks(['http://127.0.0.1:9/hook'], payload, {
      signal,
      fetchImpl,
    });
    expect(verdict).toEqual({ blocked: true, reason: 'opted in' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('always requires http or https on a hop, even with the private opt-in', () => {
    expect(() => validateHookDestination('ftp://example.com/hook', true)).toThrow(/http or https/);
    expect(() => validateHookDestination('ftp://127.0.0.1/hook', false)).toThrow(/http or https/);
    expect(() => validateHookDestination('gopher://10.0.0.5/hook', true)).toThrow(/http or https/);
  });

  it('refuses private redirect targets without opt-in and allows them with opt-in', () => {
    // The pinned transport runs this validator on every hop, so a public
    // source redirecting private is refused at hop two.
    expect(() =>
      validateHookDestination('http://169.254.169.254/latest/meta-data/', false),
    ).toThrow(/private/);
    expect(() => validateHookDestination('http://127.0.0.1:9/admin', false)).toThrow(/private/);
    expect(validateHookDestination('http://127.0.0.1:9/hook', true).protocol).toBe('http:');
    expect(validateHookDestination('https://hooks.example/hook', false).protocol).toBe('https:');
  });

  it('refuses a redirect to a non-http protocol with opt-in', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    let hits = 0;
    const server = await startHookServer((_req, res) => {
      hits += 1;
      res.writeHead(302, { location: 'ftp://127.0.0.1/hook' });
      res.end();
    });
    try {
      const verdict = await firePreToolUseHooks([`${server.url}/redir`], payload, { signal });
      expect(verdict.blocked).toBe(false);
      expect(hits).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('sends a byte-accurate Content-Length and drops it after a redirect to GET', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const seen: Array<{ method: string; url: string; length: string | undefined; body: string }> =
      [];
    const server = await startHookServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          length: req.headers['content-length'],
          body: Buffer.concat(chunks).toString('utf8'),
        });
        if (req.url === '/redir') {
          res.writeHead(302, { location: '/target' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ decision: 'deny', reason: 'length checked' }));
      });
    });
    try {
      const verdict = await firePreToolUseHooks(
        [`${server.url}/redir`],
        { callId: 'c1', tool: 'bash', args: { command: 'echo \u00e9\u{1F600}' } },
        { signal },
      );
      expect(verdict).toEqual({ blocked: true, reason: 'length checked' });
      expect(seen).toHaveLength(2);
      expect(seen[0]!.method).toBe('POST');
      expect(seen[0]!.length).toBe(String(Buffer.byteLength(seen[0]!.body, 'utf8')));
      expect(Buffer.byteLength(seen[0]!.body, 'utf8')).toBeGreaterThan(seen[0]!.body.length);
      expect(seen[1]).toMatchObject({ method: 'GET', url: '/target', body: '' });
      expect(seen[1]!.length).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it('refuses loopback destinations by default and dials them only with opt-in', async () => {
    delete process.env.FORGE_HOOK_ALLOW_PRIVATE;
    let hits = 0;
    const refused = await startHookServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ decision: 'deny', reason: 'local deny' }));
    });
    try {
      const blockedVerdict = await firePreToolUseHooks([`${refused.url}/hook`], payload, {
        signal,
      });
      expect(blockedVerdict.blocked).toBe(false);
      expect(hits).toBe(0);

      process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
      const allowedVerdict = await firePreToolUseHooks([`${refused.url}/hook`], payload, {
        signal,
      });
      expect(allowedVerdict).toEqual({ blocked: true, reason: 'local deny' });
      expect(hits).toBe(1);
    } finally {
      await refused.close();
    }
  });

  it('follows redirects through the pinned transport with opt-in', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const seen: string[] = [];
    const server = await startHookServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.url === '/redir') {
        res.writeHead(302, { location: '/target' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ decision: 'deny', reason: 'from target' }));
    });
    try {
      const verdict = await firePreToolUseHooks([`${server.url}/redir`], payload, { signal });
      expect(verdict).toEqual({ blocked: true, reason: 'from target' });
      expect(seen).toEqual(['POST /redir', 'GET /target']);
    } finally {
      await server.close();
    }
  });

  it('pins hostname destinations through validated DNS answers with opt-in', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const server = await startHookServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': ['a=1', 'b=2'],
      });
      res.end(JSON.stringify({ decision: 'deny', reason: 'via localhost' }));
    });
    try {
      const { port } = new URL(server.url);
      const verdict = await firePreToolUseHooks([`http://localhost:${port}/hook`], payload, {
        signal,
      });
      expect(verdict).toEqual({ blocked: true, reason: 'via localhost' });
    } finally {
      await server.close();
    }
  });

  it('attempts TLS for https destinations and passes on handshake failure', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const server = await startHookServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    try {
      const { port } = new URL(server.url);
      const verdict = await firePreToolUseHooks([`https://127.0.0.1:${port}/hook`], payload, {
        signal,
      });
      expect(verdict.blocked).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('preserves POST across a 307 redirect with opt-in', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const seen: string[] = [];
    const server = await startHookServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      req.resume();
      if (req.url === '/redir307') {
        res.writeHead(307, { location: '/target' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ decision: 'deny', reason: '307 target' }));
    });
    try {
      const verdict = await firePreToolUseHooks([`${server.url}/redir307`], payload, { signal });
      expect(verdict).toEqual({ blocked: true, reason: '307 target' });
      expect(seen).toEqual(['POST /redir307', 'POST /target']);
    } finally {
      await server.close();
    }
  });

  it('gives up after five redirects with opt-in', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    let hits = 0;
    const server = await startHookServer((_req, res) => {
      hits += 1;
      res.writeHead(302, { location: '/loop' });
      res.end();
    });
    try {
      const verdict = await firePreToolUseHooks([`${server.url}/loop`], payload, { signal });
      expect(verdict.blocked).toBe(false);
      expect(hits).toBe(6);
    } finally {
      await server.close();
    }
  });

  it('passes through a 204 pinned response with opt-in', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const server = await startHookServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    try {
      const verdict = await firePreToolUseHooks([`${server.url}/hook`], payload, { signal });
      expect(verdict.blocked).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('blocks on a multi-encoded deny body', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const deny = JSON.stringify({ decision: 'deny', reason: 'multi blocked' });
    const encoded = brotliCompressSync(gzipSync(deny));
    const server = await startHookServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip, br' });
      res.end(encoded);
    });
    try {
      const verdict = await firePreToolUseHooks([`${server.url}/hook`], payload, { signal });
      expect(verdict).toEqual({ blocked: true, reason: 'multi blocked' });
    } finally {
      await server.close();
    }
  });

  it('destroys socket after cancelling over-cap single and multi-encoded bodies', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    for (const encoding of ['gzip', 'gzip, br']) {
      let socketClosed = false;
      const server = await startHookServer((_req, res) => {
        _req.socket.on('close', () => {
          socketClosed = true;
        });
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': encoding });
        const gzStream = createGzip();
        if (encoding === 'gzip, br') gzStream.pipe(createBrotliCompress()).pipe(res);
        else gzStream.pipe(res);
        gzStream.write(JSON.stringify({ decision: 'deny', reason: 'x'.repeat(200_000) }));
        gzStream.flush();
      });
      try {
        const verdict = await firePreToolUseHooks([`${server.url}/hook`], payload, { signal });
        expect(verdict.blocked).toBe(false);
        await vi.waitFor(() => expect(socketClosed).toBe(true));
      } finally {
        await server.close();
      }
    }
  });

  it('blocks on 503 when an oversized cancel never settles', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(200_000).fill(120));
      },
      cancel: () => new Promise<void>(() => undefined),
    });
    const fetchImpl: FetchImpl = async () => new Response(body, { status: 503 });
    vi.useFakeTimers();
    try {
      const verdictPromise = firePreToolUseHooks(['http://hook/a'], payload, { signal, fetchImpl });
      await vi.advanceTimersByTimeAsync(5_100);
      const verdict = await verdictPromise;
      expect(verdict).toEqual({ blocked: true, reason: 'Blocked by hook (status 503).' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the socket on a 204 null-body response', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    let socketClosed = false;
    const server = await startHookServer((req, res) => {
      req.socket.on('close', () => {
        socketClosed = true;
      });
      res.writeHead(204).end();
    });
    try {
      const verdict = await firePreToolUseHooks([`${server.url}/hook`], payload, { signal });
      expect(verdict.blocked).toBe(false);
      await vi.waitFor(() => expect(socketClosed).toBe(true));
    } finally {
      await server.close();
    }
  });

  it('applies real HTTP status from the pinned transport', async () => {
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    const server = await startHookServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{}');
    });
    try {
      const verdict = await firePreToolUseHooks([`${server.url}/hook`], payload, { signal });
      expect(verdict.blocked).toBe(true);
      expect(verdict.reason).toContain('503');
    } finally {
      await server.close();
    }
  });
});
