import { describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleClient, ZaiLLMClient } from '@/lib/agent/llm';
import type { LLMChunk, LLMRequest } from '@/lib/agent/types';
import { requireProviderPreset } from '@/lib/providers/registry';
import { ToolCallAccumulators, readErrorMessage, toProviderMessages } from '@/lib/agent/llm/shared';

const preset = requireProviderPreset('deepseek');

function sseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

function makeRequest(model = 'deepseek-flash'): LLMRequest {
  return {
    model,
    messages: [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'hello' },
    ],
    tools: [
      {
        type: 'function',
        function: { name: 'bash', description: 'run a command', parameters: { type: 'object' } },
      },
    ],
    signal: new AbortController().signal,
  };
}

async function collect(client: OpenAICompatibleClient, request: LLMRequest): Promise<LLMChunk[]> {
  const chunks: LLMChunk[] = [];
  for await (const chunk of client.stream(request)) chunks.push(chunk);
  return chunks;
}

describe('OpenAICompatibleClient', () => {
  it('streams text, tool calls and usage from the provider', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://api.deepseek.com/v1/chat/completions');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer sk-test-key-123');
      const body = JSON.parse(String(init?.body)) as {
        model: string;
        stream: boolean;
        messages: Array<{ role: string }>;
        tools: Array<{ type: string }>;
      };
      expect(body.model).toBe('deepseek-flash');
      expect(body.stream).toBe(true);
      expect(body.messages.map((message) => message.role)).toEqual(['system', 'user']);
      expect(body.tools[0]!.type).toBe('function');
      return sseResponse([
        { choices: [{ delta: { content: 'Hel' } }] },
        { choices: [{ delta: { content: 'lo' } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call-1', function: { name: 'bash', arguments: '{"comm' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            { delta: { tool_calls: [{ index: 0, function: { arguments: 'and":"ls"}' } }] } },
          ],
        },
        { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
        { choices: [{ finish_reason: 'tool_calls', delta: {} }] },
      ]);
    });
    const client = new OpenAICompatibleClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-test-key-123' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());

    const text = chunks.filter((chunk) => chunk.type === 'text');
    expect(text.map((chunk) => (chunk as { delta: string }).delta)).toEqual(['Hel', 'lo']);
    const call = chunks.find((chunk) => chunk.type === 'tool_call') as {
      call: { id: string; name: string; arguments: string };
    };
    expect(call.call).toEqual({ id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' });
    expect(chunks.at(-2)).toMatchObject({
      type: 'usage',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('captures streamed reasoning_content alongside a tool call and echoes it on the next request', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) {
        return sseResponse([
          { choices: [{ delta: { reasoning_content: 'think ' } }] },
          { choices: [{ delta: { reasoning_content: 'hard', content: 'working' } }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call-1',
                      function: { name: 'bash', arguments: '{"command":"ls"}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ finish_reason: 'tool_calls', delta: {} }] },
        ]);
      }
      return sseResponse([{ choices: [{ delta: { content: 'done' } }] }]);
    });
    const client = new OpenAICompatibleClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-test-key-123' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    expect(chunks.filter((chunk) => chunk.type === 'reasoning')).toEqual([
      { type: 'reasoning', delta: 'think ' },
      { type: 'reasoning', delta: 'hard' },
    ]);
    expect(chunks.filter((chunk) => chunk.type === 'text')).toEqual([
      { type: 'text', delta: 'working' },
    ]);
    expect(chunks.find((chunk) => chunk.type === 'tool_call')).toMatchObject({
      call: { id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' },
    });

    // The follow-up request after the tool result carries reasoning_content
    // on the assistant tool_calls message, and the generic client sends no
    // thinking field of its own.
    const followUp = makeRequest();
    followUp.messages = [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: 'working',
        reasoningContent: 'think hard',
        toolCalls: [{ id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' }],
      },
      { role: 'tool', toolCallId: 'call-1', name: 'bash', content: 'file.txt' },
    ];
    await collect(client, followUp);
    const body = bodies[1]!;
    expect(body).not.toHaveProperty('thinking');
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[1]).toMatchObject({ reasoning_content: 'think hard' });
    expect(messages[1]!.tool_calls).toEqual([
      { id: 'call-1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } },
    ]);
    expect(messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'call-1' });
  });

  it('sends no Authorization header for credential-less providers', async () => {
    const ollama = requireProviderPreset('ollama');
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('Authorization')).toBeNull();
      return sseResponse([{ choices: [{ delta: { content: 'hi' } }] }]);
    });
    const client = new OpenAICompatibleClient(
      ollama,
      { kind: 'none' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest('qwen4'));
    expect(chunks[0]).toEqual({ type: 'text', delta: 'hi' });
    expect(chunks.at(-2)).toMatchObject({ type: 'usage', usage: { promptTokens: 5 } });
  });

  it('retries retryable HTTP errors before yielding', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(sseResponse([{ choices: [{ delta: { content: 'ok' } }] }]));
    const client = new OpenAICompatibleClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-test-key-123' },
      fetchMock,
    );
    const chunks = await collect(client, makeRequest());
    expect(chunks[0]).toEqual({ type: 'text', delta: 'ok' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws immediately on non-retryable errors', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('{"error":{"message":"bad key"}}', { status: 401 }));
    const client = new OpenAICompatibleClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-test-key-123' },
      fetchMock,
    );
    await expect(collect(client, makeRequest())).rejects.toThrow(/HTTP 401: bad key/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after three retryable attempts', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('rate limited', { status: 429 }));
    const client = new OpenAICompatibleClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-test-key-123' },
      fetchMock,
    );
    await expect(collect(client, makeRequest())).rejects.toThrow(/LLM request failed/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('surfaces in-stream error payloads', async () => {
    const fetchMock = vi.fn(async () => sseResponse([{ error: { message: 'context too long' } }]));
    const client = new OpenAICompatibleClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-test-key-123' },
      fetchMock as unknown as typeof fetch,
    );
    await expect(collect(client, makeRequest())).rejects.toThrow(/context too long/);
  });

  it('propagates aborts from the caller', async () => {
    const controller = new AbortController();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fetchMock = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(pull) {
          streamController = pull;
          pull.enqueue(
            new TextEncoder().encode('data: {"choices":[{"delta":{"content":"par"}}]}\n\n'),
          );
        },
      });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const client = new OpenAICompatibleClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-test-key-123' },
      fetchMock as unknown as typeof fetch,
    );
    const request = makeRequest();
    request.signal = controller.signal;
    const expectation = expect(collect(client, request)).rejects.toThrow(/Aborted/);
    setTimeout(() => controller.abort(), 30);
    await expectation;
    expect(streamController).toBeDefined();
  });

  it('keeps yielding after a malformed payload line', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: not-json\n\n'));
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'fine' } }] })}\n\n`,
          ),
        );
        controller.close();
      },
    });
    const fetchMock = vi.fn(async () => new Response(stream));
    const client = new OpenAICompatibleClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-test-key-123' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    expect(chunks[0]).toEqual({ type: 'text', delta: 'fine' });
  });
});

describe('reasoning_content echo scoping', () => {
  const historyWithReasoning: LLMRequest['messages'] = [
    { role: 'user', content: 'hello' },
    {
      role: 'assistant',
      content: 'working',
      reasoningContent: 'deepseek thought',
      toolCalls: [{ id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' }],
    },
    { role: 'tool', toolCallId: 'call-1', name: 'bash', content: 'file.txt' },
  ];

  it('echoes reasoning_content only on presets that declared the capability', async () => {
    const cases: Array<{ presetId: string; echoes: boolean }> = [
      { presetId: 'deepseek', echoes: true },
      { presetId: 'moonshot', echoes: true },
      { presetId: 'zai', echoes: true },
      { presetId: 'zhipu', echoes: true },
      { presetId: 'fireworks', echoes: true },
      { presetId: 'together', echoes: true },
      { presetId: 'groq', echoes: false },
      { presetId: 'custom', echoes: false },
      { presetId: 'openai', echoes: false },
      { presetId: 'openrouter', echoes: false },
    ];
    for (const { presetId, echoes } of cases) {
      const presetForCase = requireProviderPreset(presetId);
      let captured: Record<string, unknown> = {};
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return sseResponse([{ choices: [{ delta: { content: 'ok' } }] }]);
      });
      const client =
        presetId === 'zai'
          ? new ZaiLLMClient(presetForCase, { kind: 'none' }, fetchMock)
          : new OpenAICompatibleClient(presetForCase, { kind: 'none' }, fetchMock);
      for await (const _chunk of client.stream({
        ...makeRequest(presetForCase.defaultModel),
        messages: historyWithReasoning,
      })) {
        // Drain the stub stream; assertions read the captured body.
      }
      const messages = captured.messages as Array<Record<string, unknown>>;
      const assistant = messages.find((message) => message.role === 'assistant')!;
      expect(assistant.tool_calls).toHaveLength(1);
      if (echoes) {
        expect(assistant.reasoning_content).toBe('deepseek thought');
      } else {
        expect(assistant).not.toHaveProperty('reasoning_content');
      }
    }
  });
});

describe('toProviderMessages reasoning-only assistant entries', () => {
  it('omits a reasoning-only assistant when reasoning does not echo', () => {
    const out = toProviderMessages([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: '', reasoningContent: 'quiet thought' },
      { role: 'user', content: 'next' },
    ]);
    expect(out.map((message) => message.role)).toEqual(['user', 'user']);
  });

  it('omits a reasoning-only assistant with an empty tool call list when not echoing', () => {
    const out = toProviderMessages([
      { role: 'assistant', content: '', reasoningContent: 'quiet thought', toolCalls: [] },
    ]);
    expect(out).toEqual([]);
  });

  it('keeps the reasoning-only assistant when reasoning echoes', () => {
    const out = toProviderMessages(
      [{ role: 'assistant', content: '', reasoningContent: 'quiet thought' }],
      { echoReasoningContent: true },
    );
    expect(out).toEqual([{ role: 'assistant', content: '', reasoning_content: 'quiet thought' }]);
  });

  it('keeps an empty-content assistant that carries tool calls', () => {
    const out = toProviderMessages([
      {
        role: 'assistant',
        content: '',
        reasoningContent: 'quiet thought',
        toolCalls: [{ id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' }],
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.tool_calls).toHaveLength(1);
    expect(out[0]).not.toHaveProperty('reasoning_content');
  });

  it('keeps normal assistants and empty user messages', () => {
    const out = toProviderMessages([
      { role: 'user', content: '' },
      { role: 'assistant', content: 'done', reasoningContent: 'quiet thought' },
    ]);
    expect(out.map((message) => message.content)).toEqual(['', 'done']);
  });
});

describe('request shaping and empty streams', () => {
  it('omits the text part for image-only user messages', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      sseResponse([{ choices: [{ delta: { content: 'ok' } }] }]),
    );
    const client = new OpenAICompatibleClient(preset, { kind: 'none' }, fetchMock);
    const request = makeRequest();
    request.messages = [
      {
        role: 'user',
        content: '',
        images: [{ mediaType: 'image/png', data: 'aGk=' }],
      },
    ];
    await collect(client, request);
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)) as {
      messages: Array<{ content: Array<{ type: string }> }>;
    };
    expect(body.messages[0]!.content).toHaveLength(1);
    expect(body.messages[0]!.content[0]!.type).toBe('image_url');
  });

  it('rejects responses without a body', async () => {
    const client = new OpenAICompatibleClient(
      preset,
      { kind: 'none' },
      vi.fn(async () => new Response(null)),
    );
    await expect(collect(client, makeRequest())).rejects.toThrow(/empty stream/);
  });

  it('throws before fetching when the request signal is already aborted', async () => {
    const fetchMock = vi.fn(async () => sseResponse([]));
    const client = new OpenAICompatibleClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-test-key-123' },
      fetchMock as unknown as typeof fetch,
    );
    const controller = new AbortController();
    controller.abort();
    await expect(collect(client, { ...makeRequest(), signal: controller.signal })).rejects.toThrow(
      'Aborted',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('shared stream helpers', () => {
  it('keys an id-opened tool call without an index into the last bucket', () => {
    const accumulators = new ToolCallAccumulators();
    accumulators.add({ id: 'call-1', function: { name: 'bash', arguments: '{"command":' } });
    accumulators.add({ function: { arguments: '"ls"}' } });
    const [call] = accumulators.values();
    expect(call).toMatchObject({ id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' });
  });

  it('falls back to raw text when the error payload message is empty', async () => {
    const payload = JSON.stringify({ error: { message: '' }, message: '' });
    const response = new Response(payload, { status: 400 });
    await expect(readErrorMessage(response)).resolves.toBe(payload);
  });
});
