import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiError,
  assertSameOrigin,
  json,
  parseJsonBody,
  requestOrigin,
  safeJsonBody,
  validate,
} from '@/lib/api';
import { apiFetch, apiFetchText } from '@/lib/client/api';
import { z } from 'zod';
import { consumeSse } from '@/lib/client/sse';
import { estimateTokens } from '@/lib/agent/llm';

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api helpers', () => {
  it('json/apiError return JSON responses with the right status', async () => {
    const ok = json({ value: 1 });
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({ value: 1 });
    const bad = apiError('nope', 422);
    expect(bad.status).toBe(422);
    await expect(bad.json()).resolves.toEqual({ error: 'nope' });
  });

  it('parseJsonBody tolerates invalid and non-object bodies', async () => {
    const good = await parseJsonBody(new Request('http://x', { method: 'POST', body: '{"a":1}' }));
    expect(good).toEqual({ a: 1 });
    const broken = await parseJsonBody(
      new Request('http://x', { method: 'POST', body: 'not-json' }),
    );
    expect(broken).toEqual({});
    const array = await parseJsonBody(new Request('http://x', { method: 'POST', body: '[1,2]' }));
    expect(array).toEqual({});
    const nullBody = await parseJsonBody(new Request('http://x', { method: 'POST', body: 'null' }));
    expect(nullBody).toEqual({});
    const stringBody = await parseJsonBody(
      new Request('http://x', { method: 'POST', body: '"text"' }),
    );
    expect(stringBody).toEqual({});
  });

  it('validate returns data or a joined message', () => {
    const schema = z.object({ name: z.string().min(3), age: z.number().min(1) });
    const ok = validate(schema, { name: 'forge', age: 2 });
    expect(ok).toEqual({ success: true, data: { name: 'forge', age: 2 } });
    const bad = validate(schema, { name: 'x', age: 0 });
    expect(bad.success).toBe(false);
    if (!bad.success) expect(bad.error.length).toBeGreaterThan(0);
  });

  it('requestOrigin prefers forwarded headers only under proxy trust', () => {
    const req = new Request('http://internal/x', {
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'preview.example.space' },
    });
    const previous = process.env.FORGE_TRUST_PROXY;
    delete process.env.FORGE_TRUST_PROXY;
    try {
      // Untrusted: the forwarded host is caller-controlled and ignored.
      expect(requestOrigin(req)).toBe('http://internal');
    } finally {
      if (previous !== undefined) process.env.FORGE_TRUST_PROXY = previous;
    }
    process.env.FORGE_TRUST_PROXY = '1';
    try {
      expect(requestOrigin(req)).toBe('https://preview.example.space');
    } finally {
      if (previous === undefined) delete process.env.FORGE_TRUST_PROXY;
      else process.env.FORGE_TRUST_PROXY = previous;
    }
    const hostOnly = new Request('http://fallback/x', { headers: { host: 'plain.host' } });
    expect(requestOrigin(hostOnly)).toBe('http://plain.host');
    const bare = new Request('https://bare.example/y');
    expect(requestOrigin(bare)).toBe('https://bare.example');
    const secureHost = new Request('http://ignored/x', {
      headers: { host: 'secure.example' },
    });
    // Without forwarded proto, the protocol follows the URL scheme.
    expect(requestOrigin(secureHost)).toBe('http://secure.example');
    const httpsHost = new Request('https://ignored/x', {
      headers: { host: 'secure.example' },
    });
    expect(requestOrigin(httpsHost)).toBe('https://secure.example');
  });

  it('apiFetch parses JSON and surfaces server error messages', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (path === '/ok')
          return new Response(JSON.stringify({ hello: 'world' }), { status: 200 });
        if (path === '/broken')
          return new Response('{"error":"exploded"}', {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        return new Response('gateway down', { status: 502 });
      }),
    );
    await expect(apiFetch('/ok')).resolves.toEqual({ hello: 'world' });
    await expect(apiFetch('/broken')).rejects.toThrow('exploded');
    await expect(apiFetch('/gateway')).rejects.toThrow(/status 502/);
    await expect(
      apiFetch('/ok', { method: 'POST', body: JSON.stringify({ x: 1 }) }),
    ).resolves.toEqual({ hello: 'world' });
  });

  it('apiFetch preserves the structured error code alongside status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'gone', code: 'interaction-not-found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );
    const failure = (await apiFetch('/api/approvals').catch((error: unknown) => error)) as Error & {
      status?: number;
      code?: string;
    };
    expect(failure).toBeInstanceOf(Error);
    expect(failure.status).toBe(404);
    expect(failure.code).toBe('interaction-not-found');
  });

  it('apiFetchText returns raw bodies', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('# markdown', { status: 200 })),
    );
    await expect(apiFetchText('/export')).resolves.toBe('# markdown');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 404 })),
    );
    await expect(apiFetchText('/missing')).rejects.toThrow(/404/);
  });
});

describe('consumeSse', () => {
  function sseResponse(parts: string[]): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  }

  it('parses events across chunk boundaries and ignores noise', async () => {
    const response = sseResponse([
      ': connected\n\n',
      'data: {"type":"a","n":1}\n\ndata: {"type":"b"',
      ',"n":2}\n\n',
      'data: not-json\n\n',
      'data: [DONE]\n\n',
      'data: {"type":"c"}\n\n',
    ]);
    const events: Array<Record<string, unknown>> = [];
    await consumeSse(response, (event) => events.push(event as Record<string, unknown>));
    expect(events).toEqual([{ type: 'a', n: 1 }, { type: 'b', n: 2 }, { type: 'c' }]);
  });

  it('ignores a trailing empty data payload at stream end', async () => {
    const response = sseResponse(['data: {"type":"a"}\n\n', 'data: ']);
    const events: unknown[] = [];
    await consumeSse(response, (event) => events.push(event));
    expect(events).toEqual([{ type: 'a' }]);
  });

  it('handles CRLF and multi-line data payloads', async () => {
    const response = sseResponse(['data: {"a":\r\ndata: 1}\r\n\r\n']);
    const events: unknown[] = [];
    await consumeSse(response, (event) => events.push(event));
    expect(events).toEqual([{ a: 1 }]);
  });

  it('flushes a final event the server ended without a blank line', async () => {
    const response = sseResponse(['data: {"type":"a"}\n\ndata: {"type":"final"}']);
    const events: Array<Record<string, unknown>> = [];
    await consumeSse(response, (event) => events.push(event as Record<string, unknown>));
    expect(events).toEqual([{ type: 'a' }, { type: 'final' }]);
  });

  it('keeps CRLF frame separators intact when the terminator splits across chunks', async () => {
    // A '\r\n\r\n' frame terminator split so the trailing '\r' of chunk 1 and
    // the leading '\n' of chunk 2 must still close the frame exactly once.
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"a"}\r\n\r'));
        controller.enqueue(encoder.encode('\ndata: {"type":"b"}\n\n'));
        controller.close();
      },
    });
    const response = new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    const events: Array<Record<string, unknown>> = [];
    await consumeSse(response, (event) => events.push(event as Record<string, unknown>));
    expect(events).toEqual([{ type: 'a' }, { type: 'b' }]);
  });

  it('stops early when the signal aborts', async () => {
    const controller = new AbortController();
    const response = sseResponse(['data: {"type":"a"}\n\n', 'data: {"type":"b"}\n\n']);
    const events: unknown[] = [];
    const promise = consumeSse(
      response,
      (event) => {
        events.push(event);
        if (events.length === 1) controller.abort();
      },
      controller.signal,
    );
    await promise;
    expect(events).toHaveLength(1);
  });

  it('throws when the response has no body', async () => {
    const response = new Response(null, { status: 200 });
    await expect(consumeSse(response, () => undefined)).rejects.toThrow(/no body/);
  });
});

describe('estimateTokens', () => {
  it('uses a chars/4 heuristic', () => {
    expect(estimateTokens('abcdefgh')).toBe(2);
    expect(estimateTokens('')).toBe(0);
  });
});

describe('api guard edge cases', () => {
  const url = 'http://localhost:3000/api/sessions';

  function request(method: string, headers: Record<string, string>): Request {
    return new Request(url, { method, headers });
  }

  it('keeps the default message when an error body has no error field', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('"unexpected shape"', { status: 503 })),
    );
    await expect(apiFetch('/odd')).rejects.toThrow('Request failed with status 503');
  });

  it('safeJsonBody rethrows transport failures instead of swallowing them', async () => {
    const brokenStream = {
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        getReader: () => ({
          read: () => Promise.reject(new Error('socket torn')),
        }),
      },
    } as unknown as Request;
    await expect(safeJsonBody(brokenStream)).rejects.toThrow('socket torn');
  });

  it('assertSameOrigin tolerates a malformed request URL', () => {
    const broken = {
      method: 'POST',
      url: '::definitely-not-a-url::',
      headers: new Headers({ origin: 'http://ok.example' }),
    } as unknown as Request;
    expect(assertSameOrigin(broken)).toBeNull();
  });

  it('rejects requests with a malformed forwarded host', () => {
    // The origin itself does not match the request URL, so only the
    // forwarded-host branch could rescue it, and a malformed host must 403.
    const previous = process.env.FORGE_TRUST_PROXY;
    process.env.FORGE_TRUST_PROXY = '1';
    try {
      const guard = assertSameOrigin(
        request('POST', { Origin: 'http://evil.example', 'X-Forwarded-Host': 'not a host' }),
      );
      expect(guard?.status).toBe(403);
    } finally {
      if (previous === undefined) delete process.env.FORGE_TRUST_PROXY;
      else process.env.FORGE_TRUST_PROXY = previous;
    }
  });

  it('accepts a forwarded host match with and without an explicit proto under proxy trust', () => {
    const previous = process.env.FORGE_TRUST_PROXY;
    process.env.FORGE_TRUST_PROXY = '1';
    try {
      const withProto = assertSameOrigin(
        request('POST', {
          Origin: 'https://public.example',
          'X-Forwarded-Host': 'public.example',
          'X-Forwarded-Proto': 'https',
        }),
      );
      expect(withProto).toBeNull();
      const defaultProto = assertSameOrigin(
        request('POST', {
          Origin: 'http://public.example',
          'X-Forwarded-Host': 'public.example',
        }),
      );
      expect(defaultProto).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.FORGE_TRUST_PROXY;
      else process.env.FORGE_TRUST_PROXY = previous;
    }
  });
});
