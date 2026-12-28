import { afterEach, describe, expect, it } from 'vitest';
import { sanitizeImages, MAX_MESSAGE_BODY_BYTES } from '@/lib/agent/images';
import * as imagesModule from '@/lib/agent/images';
import { POST as postMessage } from '@/app/api/sessions/[id]/messages/route';
import { parseJsonBody, BodyTooLargeError, assertSameOrigin } from '@/lib/api';
import { OpenAICompatibleClient, AnthropicClient } from '@/lib/agent/llm';
import { historyFromMessages } from '@/lib/agent/loop';
import type { AgentMessage, LLMChunk, LLMRequest } from '@/lib/agent/types';
import type { ChatMessage } from '@/lib/types';
import type { ProviderPreset } from '@/lib/providers/types';

const PNG = { mediaType: 'image/png', data: 'aGVsbG8=' };

function expectError(result: { images: unknown[] } | { error: string }): string {
  if ('error' in result) return result.error;
  throw new Error('expected an error result');
}

describe('sanitizeImages', () => {
  it('passes allowlisted base64 images through', () => {
    const result = sanitizeImages([PNG]);
    expect(result).toEqual({ images: [PNG] });
  });

  it('caps the count and rejects unknown media types', () => {
    expect(expectError(sanitizeImages(Array.from({ length: 5 }, () => PNG)))).toContain(
      'At most 4',
    );
    expect(expectError(sanitizeImages([{ mediaType: 'image/svg+xml', data: 'x' }]))).toContain(
      'Unsupported image type',
    );
    expect(
      expectError(sanitizeImages([{ mediaType: 'image/png', data: 'not base64!' }])),
    ).toContain('base64');
    expect(expectError(sanitizeImages('nope'))).toContain('array');
    expect(sanitizeImages(undefined)).toEqual({ images: [] });
  });

  it('rejects oversized payloads', () => {
    const big = { mediaType: 'image/png', data: 'A'.repeat(MAX_MESSAGE_BODY_BYTES) };
    expect(expectError(sanitizeImages([big]))).toContain('under 2.6 MB');
  });

  it('rejects malformed items and data: prefixes', () => {
    expect(expectError(sanitizeImages([null]))).toContain('object');
    expect(expectError(sanitizeImages([[PNG]]))).toContain('object');
    expect(
      expectError(sanitizeImages([{ mediaType: 'image/png', data: 'data:image/png;base64,x' }])),
    ).toContain('base64');
  });
});

describe('parseJsonBody byte caps', () => {
  const requestWith = (chunks: string[], headers: Record<string, string> = {}): Request => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    return new Request('http://localhost/x', {
      method: 'POST',
      body: stream,
      duplex: 'half',
      headers,
    } as RequestInit);
  };

  it('rejects chunked bodies past the declared cap without a content-length', async () => {
    await expect(
      parseJsonBody(requestWith(['{"a":"'.repeat(400_000), '}']), { maxBytes: 1000 }),
    ).rejects.toBeInstanceOf(BodyTooLargeError);
  });

  it('parses chunked bodies under the cap', async () => {
    const body = await parseJsonBody(requestWith(['{"a":', '1}']), { maxBytes: 1000 });
    expect(body).toEqual({ a: 1 });
  });

  it('returns an empty object for a bodyless request', async () => {
    await expect(parseJsonBody(new Request('http://localhost/x'))).resolves.toEqual({});
  });

  it('still rejects a declared content-length past the cap up front', async () => {
    await expect(
      parseJsonBody(requestWith(['{}'], { 'content-length': String(MAX_MESSAGE_BODY_BYTES * 5) })),
    ).rejects.toBeInstanceOf(BodyTooLargeError);
  });
});

describe('assertSameOrigin malformed forwarded headers', () => {
  it('yields a 403 (not a 500) for a malformed x-forwarded-host', () => {
    const response = assertSameOrigin(
      new Request('http://localhost/api/x', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
          'X-Forwarded-Host': '!!!',
        },
      }),
    );
    expect(response?.status).toBe(403);
  });
});

const deepseek: ProviderPreset = {
  id: 'deepseek',
  label: 'DeepSeek',
  kind: 'openai-compatible',
  baseUrl: 'https://api.deepseek.test',
  docsUrl: 'https://example.test',
  models: [{ id: 'deepseek-flash', label: 'DeepSeek Flash' }],
  defaultModel: 'deepseek-flash',
  envKeys: ['DEEPSEEK_API_KEY'],
  requiresAuth: true,
  authMethods: ['api-key'],
};

function sse(lines: string[]): Response {
  const body = lines.map((line) => `${line}\n\n`).join('');
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

async function collect(
  client: { stream: (r: LLMRequest) => AsyncGenerator<LLMChunk> },
  request: LLMRequest,
): Promise<LLMChunk[]> {
  const chunks: LLMChunk[] = [];
  for await (const chunk of client.stream(request)) chunks.push(chunk);
  return chunks;
}

describe('SSE tail flush', () => {
  const request: LLMRequest = {
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    signal: new AbortController().signal,
  };

  it('keeps the final frame when the provider omits the trailing blank line', async () => {
    let calls = 0;
    const fetchMock = async () => {
      calls += 1;
      // The final usage frame arrives without a blank line, then EOF.
      return new Response(
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10}}',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    };
    const client = new OpenAICompatibleClient(
      deepseek,
      { kind: 'api-key', apiKey: 'sk-x-123456' },
      fetchMock,
    );
    const chunks = await collect(client, request);
    const usage = chunks.find((chunk) => chunk.type === 'usage') as {
      usage: { promptTokens: number };
    };
    expect(usage.usage.promptTokens).toBe(7);
    expect(calls).toBe(1);
  });

  it('handles a CRLF blank-line terminator split across chunk boundaries', async () => {
    // '\r' lands at the end of chunk 1 and its '\n' opens chunk 2: the frame
    // must close exactly once and the next frame must not swallow it.
    const body1 = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\r';
    const body2 = '\ndata: {"choices":[{"delta":{"content":"b"}}]}\n\n';
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body1));
        controller.enqueue(new TextEncoder().encode(body2));
        controller.close();
      },
    });
    const fetchMock = async () =>
      new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    const client = new OpenAICompatibleClient(
      deepseek,
      { kind: 'api-key', apiKey: 'sk-x-123456' },
      fetchMock,
    );
    const chunks = await collect(client, request);
    const text = chunks
      .filter((chunk) => chunk.type === 'text')
      .map((chunk) => (chunk as { delta: string }).delta)
      .join('');
    expect(text).toBe('ab');
  });
});

describe('stream_options usage handling', () => {
  const request: LLMRequest = {
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    signal: new AbortController().signal,
  };

  it('requests include_usage and falls back when a gateway rejects it', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi_like(async (url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) {
        return new Response('{"error":{"message":"Unknown field: stream_options"}}', {
          status: 400,
        });
      }
      return sse(['data: {"choices":[{"delta":{"content":"ok"}}]}']);
    });
    const client = new OpenAICompatibleClient(
      deepseek,
      { kind: 'api-key', apiKey: 'sk-x-123456' },
      fetchMock,
    );
    const chunks = await collect(client, request);
    expect(bodies[0]!.stream_options).toEqual({ include_usage: true });
    expect(bodies[1]!.stream_options).toBeUndefined();
    expect(chunks.some((chunk) => chunk.type === 'text')).toBe(true);
  });

  it('estimates completion tokens when no usage frame arrives', async () => {
    const fetchMock = async () => sse(['data: {"choices":[{"delta":{"content":"12345678"}}]}']);
    const client = new OpenAICompatibleClient(
      deepseek,
      { kind: 'api-key', apiKey: 'sk-x-123456' },
      fetchMock,
    );
    const chunks = await collect(client, request);
    const usage = chunks.find((chunk) => chunk.type === 'usage') as {
      usage: { completionTokens: number };
    };
    expect(usage.usage.completionTokens).toBe(2);
  });
});

function vi_like(fn: (url: string, init?: RequestInit) => Promise<Response>) {
  return fn;
}

describe('image passthrough per adapter', () => {
  it('sends image_url content parts on OpenAI-compatible requests', async () => {
    let captured: unknown = null;
    const fetchMock = async (_url: string, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body));
      return sse(['data: {"choices":[{"delta":{"content":"ok"}}]}']);
    };
    const client = new OpenAICompatibleClient(
      deepseek,
      { kind: 'api-key', apiKey: 'sk-x-123456' },
      fetchMock,
    );
    await collect(client, {
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: 'what is this?', images: [PNG] }],
      tools: [],
      signal: new AbortController().signal,
    });
    const body = captured as { messages: Array<{ content: unknown }> };
    const parts = body.messages[0]!.content as Array<Record<string, unknown>>;
    expect(Array.isArray(parts)).toBe(true);
    expect(parts[0]).toMatchObject({ type: 'image_url' });
    expect((parts[0]!.image_url as { url: string }).url).toBe('data:image/png;base64,aGVsbG8=');
    expect(parts.at(-1)).toMatchObject({ type: 'text', text: 'what is this?' });
  });

  it('sends Anthropic base64 image blocks with text after them', async () => {
    let captured: unknown = null;
    const anthropic: ProviderPreset = {
      id: 'anthropic',
      label: 'Anthropic',
      kind: 'anthropic',
      baseUrl: 'https://api.anthropic.test',
      docsUrl: 'https://example.test',
      models: [{ id: 'claude-x', label: 'Claude' }],
      defaultModel: 'claude-x',
      envKeys: ['ANTHROPIC_API_KEY'],
      requiresAuth: true,
      authMethods: ['api-key'],
    };
    const fetchMock = async (_url: string, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body));
      return sse(['data: {"type":"message_start","message":{"usage":{"input_tokens":3}}}']);
    };
    const client = new AnthropicClient(
      anthropic,
      { kind: 'api-key', apiKey: 'sk-x-123456' },
      fetchMock,
    );
    await collect(client, {
      model: 'claude-x',
      messages: [{ role: 'user', content: 'what is this?', images: [PNG] }],
      tools: [],
      signal: new AbortController().signal,
    });
    const body = captured as { messages: Array<{ content: Array<Record<string, unknown>> }> };
    const blocks = body.messages[0]!.content;
    expect(blocks[0]).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' },
    });
    expect(blocks.at(-1)).toMatchObject({ type: 'text', text: 'what is this?' });
  });
});

describe('historyFromMessages restores images', () => {
  it('maps persisted meta images onto user messages', () => {
    const messages: ChatMessage[] = [
      {
        id: 'u1',
        sessionId: 's',
        role: 'user',
        content: 'look',
        meta: { images: [PNG] },
        createdAt: '2026-01-01T00:00:00.000Z',
        toolCalls: [],
      },
    ];
    const history: AgentMessage[] = historyFromMessages(messages);
    expect(history[0]).toMatchObject({ role: 'user', content: 'look', images: [PNG] });
  });
});

describe('image body budget', () => {
  const maxImage = { mediaType: 'image/png', data: 'a'.repeat(3_333_336) };

  it('does not fit four maximum-size images in the local limit', () => {
    expect(imagesModule.fitsImageBudget([maxImage, maxImage, maxImage, maxImage], 12_000_000)).toBe(
      false,
    );
  });

  it('fits one maximum-size image in the Vercel limit but not two', () => {
    expect(imagesModule.fitsImageBudget([maxImage], 4_000_000)).toBe(true);
    expect(imagesModule.fitsImageBudget([maxImage, maxImage], 4_000_000)).toBe(false);
  });
});

describe('messages route body limit by deployment', () => {
  const KEYS = ['VERCEL', 'VERCEL_ENV'] as const;
  let saved: Array<{ key: (typeof KEYS)[number]; value: string | undefined; present: boolean }> =
    [];

  function setEnv(overrides: Partial<Record<(typeof KEYS)[number], string | undefined>>): void {
    if (saved.length === 0) {
      saved = KEYS.map((key) => ({ key, value: process.env[key], present: key in process.env }));
    }
    for (const key of KEYS) {
      const next = overrides[key];
      if (next === undefined) delete process.env[key];
      else process.env[key] = next;
    }
  }

  afterEach(() => {
    for (const { key, value, present } of saved) {
      if (present) process.env[key] = value;
      else delete process.env[key];
    }
    saved = [];
  });

  function paddedBody(totalBytes: number): string {
    const base = JSON.stringify({ content: 'x', padding: '' });
    return JSON.stringify({ content: 'x', padding: 'y'.repeat(totalBytes - base.length) });
  }

  function messageRequest(body: string): Request {
    return new Request('http://localhost/api/sessions/missing-session/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
  }

  const context = { params: Promise.resolve({ id: 'missing-session' }) };

  it('rejects a just-over-4MB body under the predicate with the 4 MB message', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await postMessage(messageRequest(paddedBody(4_000_001)), context);
    expect(res.status).toBe(413);
    await expect(res.text()).resolves.toContain('4 MB');
  });

  it('accepts the same body size past the gate locally (falls through to 404)', async () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const res = await postMessage(messageRequest(paddedBody(4_000_001)), context);
    expect(res.status).toBe(404);
  });

  it('names 12 MB locally and 4 MB under the predicate over the local cap', async () => {
    const big = paddedBody(12_000_001);
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const local = await postMessage(messageRequest(big), context);
    expect(local.status).toBe(413);
    await expect(local.text()).resolves.toContain('12 MB');
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const hosted = await postMessage(messageRequest(big), context);
    expect(hosted.status).toBe(413);
    await expect(hosted.text()).resolves.toContain('4 MB');
  });
});

describe('sanitizeImages branch coverage', () => {
  it('handles missing media types and non-string data', () => {
    expect(expectError(sanitizeImages([{ data: PNG.data }]))).toContain('(missing)');
    expect(expectError(sanitizeImages([{ mediaType: 123, data: PNG.data }]))).toContain(
      '(missing)',
    );
    expect(expectError(sanitizeImages([{ mediaType: 'image/png' }]))).toContain('base64');
    expect(expectError(sanitizeImages([{ mediaType: 'image/png', data: 42 }]))).toContain('base64');
  });
});
