import { describe, expect, it, vi } from 'vitest';
import { AnthropicClient, OpenAICompatibleClient, ZaiLLMClient } from '@/lib/agent/llm';
import type { AgentMessage, LLMChunk, LLMClient, LLMRequest } from '@/lib/agent/types';
import { requireProviderPreset } from '@/lib/providers/registry';
import { assertPublicUrl } from '@/lib/tools/web';
import { HarnessStore } from '@/lib/db';

const deepseek = requireProviderPreset('deepseek');
const anthropic = requireProviderPreset('anthropic');
const zai = requireProviderPreset('zai');

function sse(rawLines: Array<string | Record<string, unknown>>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of rawLines) {
        const payload =
          typeof line === 'string' ? line.replace(/^data:\s*/, '') : JSON.stringify(line);
        controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

function emptyBodyResponse(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

function requestWith(messages: AgentMessage[], model = 'deepseek-chat'): LLMRequest {
  return {
    model,
    messages,
    tools: [],
    signal: new AbortController().signal,
  };
}

async function collect(client: LLMClient, request: LLMRequest): Promise<LLMChunk[]> {
  const chunks: LLMChunk[] = [];
  for await (const chunk of client.stream(request)) chunks.push(chunk);
  return chunks;
}

const userOnly = [{ role: 'user' as const, content: 'hello' }];

describe('llm fallback branches', () => {
  it('sends oauth bearer tokens for OpenAI-compatible providers', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer oauth-access-token');
      return emptyBodyResponse();
    });
    void 0;
    const client = new OpenAICompatibleClient(
      deepseek,
      { kind: 'oauth', accessToken: 'oauth-access-token' },
      fetchMock,
    );
    const chunks = await collect(client, requestWith(userOnly));
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('rejects pre-aborted signals for every adapter', async () => {
    const controller = new AbortController();
    controller.abort();
    const clients = [
      new OpenAICompatibleClient(deepseek, { kind: 'none' }, vi.fn()),
      new AnthropicClient(anthropic, { kind: 'api-key', apiKey: 'sk-ant-x-123' }, vi.fn()),
      new ZaiLLMClient(zai, { kind: 'api-key', apiKey: 'test-key' }, vi.fn()),
    ];
    for (const client of clients) {
      const request = requestWith(userOnly, 'model');
      request.signal = controller.signal;
      await expect(collect(client, request)).rejects.toThrow(/Aborted/);
    }
  });

  it('falls back to the generic message for empty in-stream errors', async () => {
    const fetchMock = vi.fn(async () => sse(['data: {"error":{"message":""}}']));
    const client = new OpenAICompatibleClient(deepseek, { kind: 'none' }, fetchMock);
    await expect(collect(client, requestWith(userOnly))).rejects.toThrow(
      /The model endpoint returned an error/,
    );
  });

  it('normalises non-object tool arguments to empty inputs', async () => {
    const argsVariants = ['null', '[1,2]', '5', '""'];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      void init;
      return sse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":3}}}',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"bash"}}',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":2}}',
      ]);
    });
    const client = new AnthropicClient(
      anthropic,
      { kind: 'api-key', apiKey: 'sk-ant-x-123' },
      fetchMock,
    );
    for (const arguments_ of argsVariants) {
      fetchMock.mockClear();
      const request = requestWith(
        [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'c1', name: 'bash', arguments: arguments_ }],
          },
          { role: 'tool', toolCallId: 'c1', name: 'bash', content: 'done' },
        ],
        'claude-sonnet-4-5',
      );
      const chunks = await collect(client, request);
      expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' });
    }
  });

  it('merges consecutive user messages for Anthropic', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string }> };
      expect(body.messages).toHaveLength(1);
      expect(body.messages[0]!.role).toBe('user');
      return sse(
        [
          { type: 'message_start', message: { usage: { input_tokens: 1 } } },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 1 },
          },
        ].map((event) => `data: ${JSON.stringify(event)}`),
      );
    });
    const client = new AnthropicClient(
      anthropic,
      { kind: 'api-key', apiKey: 'sk-ant-x-123' },
      fetchMock,
    );
    const chunks = await collect(
      client,
      requestWith(
        [
          { role: 'user', content: 'one' },
          { role: 'user', content: 'two' },
        ],
        'claude-sonnet-4-5',
      ),
    );
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'end_turn' });
  });

  it('drops empty assistant messages for Anthropic and handles missing ids', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: unknown[] };
      expect(body.messages).toHaveLength(1);
      return sse([
        { type: 'content_block_start', content_block: { type: 'tool_use' } },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      ]);
    });
    const client = new AnthropicClient(
      anthropic,
      { kind: 'api-key', apiKey: 'sk-ant-x-123' },
      fetchMock,
    );
    const chunks = await collect(
      client,
      requestWith(
        [
          { role: 'assistant', content: '' },
          { role: 'user', content: 'go' },
          { role: 'tool', content: 'result without id' },
        ],
        'claude-sonnet-4-5',
      ),
    );
    const call = chunks.find((chunk) => chunk.type === 'tool_call') as {
      call: { id: string; name: string; arguments: string };
    };
    expect(call?.call?.id).toMatch(/^call_/);
    expect(call?.call.name).toBe('unknown');
    expect(call?.call.arguments).toBe('{}');
  });

  it('uses fallback text for anthropic stream errors without messages', async () => {
    const fetchMock = vi.fn(async () => sse(['data: {"type":"error"}']));
    const client = new AnthropicClient(
      anthropic,
      { kind: 'api-key', apiKey: 'sk-ant-x-123' },
      fetchMock,
    );
    await expect(collect(client, requestWith(userOnly, 'claude-sonnet-4-5'))).rejects.toThrow(
      /Anthropic stream error/,
    );
  });

  it('handles anthropic message_start without usage and index-less blocks', async () => {
    const fetchMock = vi.fn(async () =>
      sse([
        'data: {"type":"message_start","message":{}}',
        'data: {"type":"content_block_start","content_block":{"type":"tool_use","id":"idx","name":"bash"}}',
        'data: {"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{}"}}',
        'data: {"type":"message_delta","delta":{}}',
      ]),
    );
    const client = new AnthropicClient(
      anthropic,
      { kind: 'api-key', apiKey: 'sk-ant-x-123' },
      fetchMock,
    );
    const chunks = await collect(client, requestWith(userOnly, 'claude-sonnet-4-5'));
    expect(chunks.find((chunk) => chunk.type === 'tool_call')).toMatchObject({
      call: { id: 'idx', arguments: '{}' },
    });
  });

  it('stringifies non-error rejections from the fetch layer', async () => {
    const fetchMock = vi.fn(async () => Promise.reject('socket exploded'));
    const client = new OpenAICompatibleClient(deepseek, { kind: 'none' }, fetchMock);
    await expect(collect(client, requestWith(userOnly))).rejects.toThrow(/socket exploded/);
    const anthropicClient = new AnthropicClient(
      anthropic,
      { kind: 'api-key', apiKey: 'sk-ant-x-123' },
      fetchMock,
    );
    await expect(
      collect(anthropicClient, requestWith(userOnly, 'claude-sonnet-4-5')),
    ).rejects.toThrow(/socket exploded/);
  });

  it('requests enabled thinking for the built-in provider', async () => {
    vi.stubEnv('HARNESS_THINKING', 'enabled');
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'),
            );
            controller.close();
          },
        }),
      );
    });
    const client = new ZaiLLMClient(zai, { kind: 'api-key', apiKey: 'test-key' }, fetchImpl);
    const chunks = await collect(client, requestWith(userOnly, 'glm-4-plus'));
    expect(chunks[0]).toEqual({ type: 'text', delta: 'ok' });
    expect(bodies[0]!.thinking).toEqual({ type: 'enabled' });
    vi.unstubAllEnvs();
  });

  it('applies per-field usage fallbacks in Z.AI streams', async () => {
    const fetchImpl = vi.fn(async () => {
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const line of [
              'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"bash"}}]}}]}',
              'data: {"usage":{"prompt_tokens":null,"completion_tokens":null,"total_tokens":null}}',
              'data: {"choices":[{"finish_reason":null}]}',
            ]) {
              controller.enqueue(encoder.encode(`${line}\n\n`));
            }
            controller.close();
          },
        }),
      );
    });
    const client = new ZaiLLMClient(zai, { kind: 'api-key', apiKey: 'test-key' }, fetchImpl);
    const chunks = await collect(client, requestWith(userOnly, 'glm-4-plus'));
    expect(chunks.find((chunk) => chunk.type === 'tool_call')).toMatchObject({
      call: { name: 'bash', arguments: '{}' },
    });
    expect(chunks.at(-2)).toMatchObject({
      type: 'usage',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('treats token-endpoint 200 responses without tokens as failures', async () => {
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = 'client-123';
    const { createAuthorizeStart, exchangeOAuthCode } = await import('@/lib/providers/oauth');
    const store = new HarnessStore(':memory:');
    const { state } = createAuthorizeStart('anthropic', 'http://localhost:3000', store);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
    await expect(exchangeOAuthCode('anthropic', { code: 'abc', state }, store)).rejects.toThrow(
      /Token endpoint returned 200/,
    );
    delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
    vi.unstubAllGlobals();
  });

  it('supports public url guards for every private range', () => {
    for (const url of [
      'http://172.16.0.1/',
      'http://172.31.255.255/',
      'http://10.1.2.3/',
      'http://192.168.0.1/',
      'http://169.254.1.1/',
      'http://127.0.0.1/',
      'http://localhost/',
      'http://metadata.google.internal/',
    ]) {
      expect(() => assertPublicUrl(url)).toThrow(/private or local/);
    }
    expect(() => assertPublicUrl('https://example.com')).not.toThrow();
  });
});

describe('extra llm fallbacks', () => {
  it('treats string in-stream errors as messages', async () => {
    const fetchMock = vi.fn(async () => sse(['data: {"error":"plain error"}']));
    const client = new OpenAICompatibleClient(deepseek, { kind: 'none' }, fetchMock);
    await expect(collect(client, requestWith(userOnly))).rejects.toThrow(/plain error/);
  });

  it('falls back to unknown names for Z.AI tool calls without names', async () => {
    const fetchImpl = vi.fn(async () => {
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"tool_calls":[{"id":"z2"}]}}]}\n\n'),
            );
            controller.close();
          },
        }),
      );
    });
    const client = new ZaiLLMClient(zai, { kind: 'api-key', apiKey: 'test-key' }, fetchImpl);
    const chunks = await collect(client, requestWith(userOnly, 'glm-4-plus'));
    expect(chunks.find((chunk) => chunk.type === 'tool_call')).toMatchObject({
      call: { id: 'z2', name: 'unknown', arguments: '{}' },
    });
  });

  it('aborts between payloads using explicit generator steps', async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    const create = vi.fn(async () => {
      return new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'),
          );
          setTimeout(() => {
            // The test aborts and abandons the iterator before this timer
            // fires, and aborting cancels the stream. Enqueueing into the
            // closed controller would then throw inside a raw timer and
            // surface as an unhandled error that turns the whole run red.
            try {
              streamController.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"second"}}]}\n\n'),
              );
              streamController.close();
            } catch {
              // Expected: the consumer aborted before the second payload.
            }
          }, 60);
        },
      });
    });
    const client = new OpenAICompatibleClient(
      deepseek,
      { kind: 'none' },
      async () =>
        new Response(await create(), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    );
    const request = requestWith(userOnly);
    request.signal = controller.signal;
    const iterator = client.stream(request);
    let first: LLMChunk | undefined;
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      if (step.value.type === 'text') {
        first = step.value;
        break;
      }
    }
    expect(first).toEqual({ type: 'text', delta: 'first' });
    controller.abort();
    await expect(iterator.next()).rejects.toThrow(/Aborted/);
  }, 10_000);
});
