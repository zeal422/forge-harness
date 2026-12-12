import { describe, expect, it, vi } from 'vitest';

import { AnthropicClient, OpenAICompatibleClient, ZaiLLMClient } from '@/lib/agent/llm';
import type { LLMClient } from '@/lib/agent/types';
import type { AgentMessage, LLMChunk, LLMRequest } from '@/lib/agent/types';
import { requireProviderPreset } from '@/lib/providers/registry';

const deepseek = requireProviderPreset('deepseek');

const anthropic = requireProviderPreset('anthropic');
const zai = requireProviderPreset('zai');

function sse(rawLines: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of rawLines) controller.enqueue(encoder.encode(`${line}\n\n`));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

function requestWith(messages: AgentMessage[], model = 'deepseek-chat'): LLMRequest {
  return {
    model,
    messages,
    tools: [
      {
        type: 'function',
        function: { name: 'bash', description: 'd', parameters: { type: 'object' } },
      },
    ],
    signal: new AbortController().signal,
  };
}

async function collect(client: LLMClient, request: LLMRequest): Promise<LLMChunk[]> {
  const chunks: LLMChunk[] = [];
  for await (const chunk of client.stream(request)) chunks.push(chunk);
  return chunks;
}

describe('llm micro-branches', () => {
  it('maps assistant tool calls and tool results for OpenAI-compatible providers', async () => {
    let body: unknown;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return sse(['data: {"choices":[{"delta":{"content":"ok"}}]}']);
    });
    const client = new OpenAICompatibleClient(
      deepseek,
      { kind: 'api-key', apiKey: 'sk-x-123456' },
      fetchMock,
    );
    const chunks = await collect(
      client,
      requestWith([
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: 'thinking',
          toolCalls: [{ id: 'c1', name: 'bash', arguments: '{"command":"ls"}' }],
        },
        { role: 'tool', toolCallId: 'c1', name: 'bash', content: 'out' },
      ]),
    );
    expect(chunks[0]).toEqual({ type: 'text', delta: 'ok' });
    const parsed = body as {
      messages: Array<{ role: string; tool_call_id?: string; tool_calls?: unknown[] }>;
    };
    expect(parsed.messages).toHaveLength(3);
    expect(parsed.messages[1]!.tool_calls).toHaveLength(1);
    expect(parsed.messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'c1' });
  });

  it('aborts before connecting when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new Error('The operation was aborted');
      return sse(['data: {"choices":[{"delta":{"content":"nope"}}]}']);
    });
    const client = new OpenAICompatibleClient(
      deepseek,
      { kind: 'api-key', apiKey: 'sk-x-123456' },
      fetchMock,
    );
    const request = requestWith([{ role: 'user', content: 'hi' }]);
    request.signal = controller.signal;
    await expect(collect(client, request)).rejects.toThrow(/Aborted/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('parses error bodies of every shape', async () => {
    const bodies = [
      '{"error":"plain string"}',
      '{"error":{"message":"nested message"}}',
      '{"message":"top level message"}',
      'totally not json',
      '',
    ];
    for (const body of bodies) {
      const fetchMock = vi.fn(async () => new Response(body, { status: 400 }));
      const client = new OpenAICompatibleClient(
        deepseek,
        { kind: 'api-key', apiKey: 'sk-x-123456' },
        fetchMock,
      );
      await expect(collect(client, requestWith([{ role: 'user', content: 'x' }]))).rejects.toThrow(
        /HTTP 400/,
      );
      expect(fetchMock.mock.calls.length).toBe(1);
    }
  });

  it('handles partial tool deltas, missing fields and bare data lines', async () => {
    const fetchMock = vi.fn(async () =>
      sse([
        'data:',
        'data: {"choices":[{"delta":{"tool_calls":[{"id":"only-id"}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"bash"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}',
        'data: {"choices":[{"delta":{}}]}',
        'data: {"choices":[]}',
        'data: {"usage":{"prompt_tokens":null}}',
        'data: {"choices":[{"finish_reason":null}]}',
      ]),
    );
    const client = new OpenAICompatibleClient(
      deepseek,
      { kind: 'api-key', apiKey: 'sk-x-123456' },
      fetchMock,
    );
    const chunks = await collect(client, requestWith([{ role: 'user', content: 'x' }]));
    const call = chunks.find((chunk) => chunk.type === 'tool_call') as {
      call: { id: string; name: string; arguments: string };
    };
    expect(call.call).toEqual({ id: 'only-id', name: 'bash', arguments: '{}' });
    expect(chunks.at(-2)).toMatchObject({
      type: 'usage',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('retries on HTTP 5xx failures', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response('boom', { status: 500 });
      return sse(['data: {"choices":[{"delta":{"content":"fine"}}]}']);
    });
    const client = new OpenAICompatibleClient(
      deepseek,
      { kind: 'api-key', apiKey: 'sk-x-123456' },
      fetchMock,
    );
    const chunks = await collect(client, requestWith([{ role: 'user', content: 'x' }]));
    expect(chunks[0]).toEqual({ type: 'text', delta: 'fine' });
    expect(calls).toBe(2);
  });

  it('ignores stray anthropic deltas and missing indexes', async () => {
    const fetchMock = vi.fn(async () =>
      sse([
        'data: {"type":"content_block_delta","index":7,"delta":{"type":"input_json_delta","partial_json":"{\\"x\\":1}"}}',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}',
        'data: {"type":"message_delta","usage":{"output_tokens":3}}',
      ]),
    );
    const client = new AnthropicClient(
      anthropic,
      { kind: 'api-key', apiKey: 'sk-ant-x-123' },
      fetchMock,
    );
    const chunks = await collect(
      client,
      requestWith([{ role: 'user', content: 'hi' }], 'claude-sonnet-4-5'),
    );
    expect(chunks.find((chunk) => chunk.type === 'tool_call')).toBeUndefined();
    expect(chunks.at(-2)).toMatchObject({ type: 'usage', usage: { completionTokens: 3 } });
  });

  it('uses bearer auth when anthropic credentials are oauth', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer oauth-access-token');
      return sse([]);
    });
    const client = new AnthropicClient(
      anthropic,
      { kind: 'oauth', accessToken: 'oauth-access-token' },
      fetchMock,
    );
    const chunks = await collect(client, requestWith([], 'claude-sonnet-4-5'));
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('skips malformed payloads in Z.AI streams and estimates usage', async () => {
    const encoder = new TextEncoder();
    const fetchImpl = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {broken json\n\n'));
            controller.enqueue(encoder.encode('data:\n\n'));
            controller.enqueue(encoder.encode('event: ping\n\n'));
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: 'z' } }] })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
      );
    const client = new ZaiLLMClient(zai, { kind: 'api-key', apiKey: 'test-key' }, fetchImpl);
    const chunks = await collect(
      client,
      requestWith([{ role: 'user', content: 'hello' }], 'glm-4-plus'),
    );
    expect(chunks[0]).toEqual({ type: 'text', delta: 'z' });
    expect(chunks.at(-2)).toMatchObject({ type: 'usage', usage: { promptTokens: 2 } });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('yields partial tool calls from Z.AI streams', async () => {
    const encoder = new TextEncoder();
    const fetchImpl = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const line of [
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"z1","function":{"name":"bash"}}]}}]}',
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"command\\":\\"pwd\\"}"}}]}}]}',
            ]) {
              controller.enqueue(encoder.encode(`${line}\n\n`));
            }
            controller.close();
          },
        }),
      );
    const client = new ZaiLLMClient(zai, { kind: 'api-key', apiKey: 'test-key' }, fetchImpl);
    const chunks = await collect(
      client,
      requestWith([{ role: 'user', content: 'x' }], 'glm-4-plus'),
    );
    expect(chunks.find((chunk) => chunk.type === 'tool_call')).toMatchObject({
      call: { id: 'z1', name: 'bash', arguments: '{"command":"pwd"}' },
    });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });
});
