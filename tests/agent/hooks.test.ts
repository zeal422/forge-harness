import { describe, expect, it, vi } from 'vitest';
import {
  firePostToolUseHooks,
  firePreToolUseHooks,
  fireRunEndHooks,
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

describe('default fetch transport', () => {
  it('treats unreachable endpoints as pass-through using real fetch', async () => {
    // Port 1 refuses instantly; this exercises the module-level fetch path.
    const verdict = await firePreToolUseHooks(['http://127.0.0.1:1/hook'], payload, { signal });
    expect(verdict.blocked).toBe(false);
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

describe('global fetch fallback', () => {
  it('uses the global fetch when no implementation is injected', async () => {
    const globalFetch = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', globalFetch);
    try {
      await firePostToolUseHooks(
        ['http://hook/global'],
        { ...payload, status: 'success', output: 'done', durationMs: 5 },
        { signal },
      );
      await fireRunEndHooks(['http://hook/global'], { status: 'completed', stats: {} }, { signal });
      expect(globalFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
