import { describe, expect, it, vi } from 'vitest';
import { OpenAIResponsesClient } from '@/lib/agent/llm';
import { toResponsesInput } from '@/lib/agent/llm/openai-responses';
import type { LLMChunk, LLMRequest } from '@/lib/agent/types';
import { historyFromMessages } from '@/lib/agent/loop';
import { requireProviderPreset } from '@/lib/providers/registry';

const openai = requireProviderPreset('openai');
const REASONING_ITEM = {
  type: 'reasoning',
  id: 'rs_1',
  encrypted_content: 'enc123',
  summary: [],
};
const FUNCTION_ITEM = {
  type: 'function_call',
  id: 'fc_1',
  call_id: 'call_1',
  name: 'bash',
  arguments: '{"command":"ls"}',
  status: 'completed',
};

function sseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

function makeRequest(model = 'gpt-6.2-sol', withTools = true): LLMRequest {
  return {
    model,
    messages: [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'hello' },
    ],
    tools: withTools
      ? [
          {
            type: 'function',
            function: { name: 'bash', description: 'run', parameters: { type: 'object' } },
          },
        ]
      : [],
    signal: new AbortController().signal,
  };
}

async function collect(client: OpenAIResponsesClient, request: LLMRequest): Promise<LLMChunk[]> {
  const chunks: LLMChunk[] = [];
  for await (const chunk of client.stream(request)) chunks.push(chunk);
  return chunks;
}

function turnOneEvents(withUsage = true): unknown[] {
  return [
    { type: 'response.output_item.done', output_index: 0, item: REASONING_ITEM },
    { type: 'response.output_text.delta', delta: 'working' },
    {
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_1',
      output_index: 1,
      delta: '{"command":"ls"}',
    },
    { type: 'response.output_item.done', output_index: 1, item: FUNCTION_ITEM },
    ...(withUsage
      ? [
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
              output: [REASONING_ITEM, FUNCTION_ITEM],
            },
          },
        ]
      : []),
  ];
}

describe('OpenAIResponsesClient fallbacks', () => {
  it('stays on Chat Completions for other presets and non-GPT-6 models', async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(String(url));
      return sseResponse([{ choices: [{ delta: { content: 'chat' } }] }]);
    });
    const deepseek = new OpenAIResponsesClient(
      requireProviderPreset('deepseek'),
      { kind: 'none' },
      fetchMock,
    );
    await collect(deepseek, makeRequest('gpt-6.2-sol'));
    const other = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    await collect(other, makeRequest('gpt-4o'));
    expect(urls).toEqual([
      'https://api.deepseek.com/v1/chat/completions',
      'https://api.openai.com/v1/chat/completions',
    ]);
  });

  it('handles missing system instructions, index-only call keys, and empty usage fields', async () => {
    let capturedBody: Record<string, unknown> = {};
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer oauth-token');
      return sseResponse([
        { type: 'response.output_text.delta', delta: 'hi' },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: 'partial' },
        { type: 'response.function_call_arguments.done', output_index: 0 },
        {
          type: 'response.output_item.done',
          item: { type: 'function_call', name: 'bash', arguments: '{"command":"ls"}' },
        },
        { type: 'response.completed', response: { usage: {} } },
      ]);
    });
    const client = new OpenAIResponsesClient(
      openai,
      { kind: 'oauth', accessToken: 'oauth-token' },
      fetchMock as unknown as typeof fetch,
    );
    const request = makeRequest();
    request.messages = [{ role: 'user', content: 'hello' }];
    const chunks = await collect(client, request);
    expect(capturedBody).not.toHaveProperty('instructions');
    const call = chunks.find((chunk) => chunk.type === 'tool_call') as {
      call: { id: string; name: string; arguments: string };
    };
    expect(call.call.name).toBe('bash');
    expect(call.call.arguments).toBe('{"command":"ls"}');
    expect(call.call.id).toMatch(/^call_/);
    expect(chunks.find((chunk) => chunk.type === 'usage')).toMatchObject({
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' });
  });

  it('registers completed-output function calls once even when done items repeat them', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { type: 'response.output_item.done', output_index: 0, item: FUNCTION_ITEM },
        {
          type: 'response.completed',
          response: {
            usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
            output: [FUNCTION_ITEM],
          },
        },
      ]),
    );
    const client = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    const chunks = await collect(client, makeRequest());
    expect(chunks.filter((chunk) => chunk.type === 'tool_call')).toHaveLength(1);
    expect(chunks.filter((chunk) => chunk.type === 'responses_output')).toEqual([
      { type: 'responses_output', item: FUNCTION_ITEM },
    ]);
  });

  it('emits items that only appear in response.completed', async () => {
    const anonymousReasoning = { type: 'reasoning', encrypted_content: 'enc-anon', summary: [] };
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { type: 'response.output_text.delta', delta: 'hi' },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
            output: [anonymousReasoning, FUNCTION_ITEM],
          },
        },
      ]),
    );
    const client = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    const chunks = await collect(client, makeRequest());
    expect(chunks.filter((chunk) => chunk.type === 'responses_output')).toEqual([
      { type: 'responses_output', item: anonymousReasoning },
      { type: 'responses_output', item: FUNCTION_ITEM },
    ]);
    expect(chunks.find((chunk) => chunk.type === 'tool_call')).toMatchObject({
      call: { id: 'call_1', name: 'bash' },
    });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' });
  });

  it('finishes with stop when a Responses turn returns no calls', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { type: 'response.output_text.delta', delta: 'plain answer' },
        {
          type: 'response.completed',
          response: { usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 }, output: [] },
        },
      ]),
    );
    const client = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    const chunks = await collect(client, makeRequest());
    expect(chunks.filter((chunk) => chunk.type === 'tool_call')).toHaveLength(0);
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('retries a retryable failure before yielding, but not after', async () => {
    let calls = 0;
    const retrying = new OpenAIResponsesClient(
      openai,
      { kind: 'none' },
      vi.fn(async () => {
        calls += 1;
        return calls === 1
          ? new Response('slow down', { status: 429 })
          : sseResponse(turnOneEvents());
      }) as unknown as typeof fetch,
    );
    const chunks = await collect(retrying, makeRequest());
    expect(calls).toBe(2);
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' });

    let yieldedCalls = 0;
    const yielded = new OpenAIResponsesClient(
      openai,
      { kind: 'none' },
      vi.fn(async () => {
        yieldedCalls += 1;
        return sseResponse([
          { type: 'response.output_text.delta', delta: 'partial' },
          { type: 'error', error: { message: 'rate limit exploded' } },
        ]);
      }) as unknown as typeof fetch,
    );
    await expect(collect(yielded, makeRequest())).rejects.toThrow(/rate limit exploded/);
    expect(yieldedCalls).toBe(1);
  });

  it('uses the fallback message for a bare error event', async () => {
    const client = new OpenAIResponsesClient(
      openai,
      { kind: 'none' },
      vi.fn(async () => sseResponse([{ type: 'error' }])),
    );
    await expect(collect(client, makeRequest())).rejects.toThrow(/endpoint returned an error/);
  });

  it('throws before fetching when the request signal is already aborted', async () => {
    const fetchMock = vi.fn(async () => sseResponse(turnOneEvents()));
    const client = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    const request = makeRequest();
    const controller = new AbortController();
    controller.abort();
    request.signal = controller.signal;
    await expect(collect(client, request)).rejects.toThrow('Aborted');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('toResponsesInput malformed-item defense', () => {
  it('never transmits non-object, typeless, or unknown items and normalizes malformed function_calls', () => {
    const items = toResponsesInput([
      {
        role: 'assistant',
        content: '',
        responsesOutput: [
          null,
          'junk',
          {},
          { type: 'bogus', id: 'x' },
          { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc' },
          { type: 'function_call' },
          { type: 'function_call', call_id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'hi' }],
          },
        ] as never,
      },
    ]);
    expect(items).toEqual([
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc' },
      { type: 'function_call', call_id: 'call', name: 'unknown', arguments: '{}' },
      { type: 'function_call', call_id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'hi' }],
      },
    ]);
  });
});

describe('duplicate Responses call ids', () => {
  it('pairs remapped function_calls and outputs positionally across turns', async () => {
    const record = (id: string, instanceId: string, messageId: string, result: string) => ({
      id,
      toolCallInstanceId: instanceId,
      messageId,
      tool: 'bash' as const,
      args: {},
      status: 'success' as const,
      result,
      data: null,
      durationMs: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const stored = [
      {
        id: 'm1',
        sessionId: 's1',
        role: 'assistant' as const,
        content: 'one',
        meta: {
          responsesOutput: [
            { type: 'function_call', id: 'fc_1', call_id: 'call_0', name: 'bash', arguments: '{}' },
          ],
        },
        createdAt: '2026-01-01T00:00:00.000Z',
        toolCalls: [record('call_0', 'call_0', 'm1', 'r1')],
      },
      {
        id: 'm2',
        sessionId: 's1',
        role: 'assistant' as const,
        content: 'two',
        meta: {
          responsesOutput: [
            { type: 'function_call', id: 'fc_2', call_id: 'call_0', name: 'bash', arguments: '{}' },
          ],
        },
        createdAt: '2026-01-01T00:00:01.000Z',
        toolCalls: [record('call_0#2', 'call_0#2', 'm2', 'r2')],
      },
    ];
    const rebuilt = historyFromMessages(stored as Parameters<typeof historyFromMessages>[0]);
    const input = toResponsesInput(rebuilt);
    const calls = input.filter((item) => item.type === 'function_call').map((item) => item.call_id);
    const outputs = input
      .filter((item) => item.type === 'function_call_output')
      .map((item) => item.call_id);
    expect(calls).toEqual(['call_0', 'call_0_2']);
    expect(outputs).toEqual(calls);
  });
});

describe('OpenAIResponsesClient stream fallbacks', () => {
  it('yields unknown-name calls from bare argument fragments and estimates usage', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { type: 'response.output_text.delta', delta: 'hi' },
        { type: 'response.function_call_arguments.delta', delta: '{"a":1}' },
        { type: 'response.function_call_arguments.done' },
        { type: 'response.function_call_arguments.done', item_id: 'fc_y', arguments: '{"b":2}' },
        {
          type: 'response.output_item.done',
          item: { type: 'function_call', call_id: 'call_y', name: 'bash' },
        },
        { type: 'response.completed', response: { output: [] } },
      ]),
    );
    const client = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    const chunks = await collect(client, makeRequest());
    const calls = chunks
      .filter((chunk) => chunk.type === 'tool_call')
      .map((chunk) => (chunk as { call: { id: string; name: string; arguments: string } }).call);
    expect(calls).toContainEqual(
      expect.objectContaining({ name: 'unknown', arguments: '{"a":1}' }),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({ name: 'unknown', arguments: '{"b":2}' }),
    );
    expect(calls).toContainEqual({ id: 'call_y', name: 'bash', arguments: '{}' });
    const usage = chunks.find((chunk) => chunk.type === 'usage') as {
      usage: { promptTokens: number };
    };
    expect(usage.usage.promptTokens).toBeGreaterThan(0);
  });

  it('aborts a hanging stream from the caller signal', async () => {
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          // Both frames ride one chunk: the second stays buffered in the
          // SSE parser while the client is suspended on the first chunk.
          controller.enqueue(
            encoder.encode(
              'data: {"type":"response.output_text.delta","delta":"par"}\n\n' +
                'data: {"type":"response.output_text.delta","delta":"tial"}\n\n',
            ),
          );
        },
      });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const client = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    const controller = new AbortController();
    const request = makeRequest();
    request.signal = controller.signal;
    const chunks: LLMChunk[] = [];
    const collecting = (async () => {
      for await (const chunk of client.stream(request)) chunks.push(chunk);
    })();
    const expectation = expect(collecting).rejects.toThrow(/Aborted/);
    await vi.waitFor(() => expect(chunks.length).toBeGreaterThan(0));
    controller.abort();
    await expectation;
  });

  it('retries non-Error rejections by their message and then fails', async () => {
    const fetchMock = vi.fn(async () => Promise.reject('rate limit string failure'));
    const client = new OpenAIResponsesClient(
      openai,
      { kind: 'none' },
      fetchMock as unknown as typeof fetch,
    );
    await expect(collect(client, makeRequest())).rejects.toThrow(/rate limit string failure/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
