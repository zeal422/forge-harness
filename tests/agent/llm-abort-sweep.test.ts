import { describe, expect, it, vi } from 'vitest';
import { AnthropicClient, ZaiLLMClient } from '@/lib/agent/llm';
import type { AgentMessage, LLMChunk, LLMClient, LLMRequest } from '@/lib/agent/types';
import { requireProviderPreset } from '@/lib/providers/registry';

const anthropic = requireProviderPreset('anthropic');
const zai = requireProviderPreset('zai');

function requestWith(messages: AgentMessage[], model = 'deepseek-flash'): LLMRequest {
  return { model, messages, tools: [], signal: new AbortController().signal };
}

async function collect(client: LLMClient, request: LLMRequest): Promise<LLMChunk[]> {
  const chunks: LLMChunk[] = [];
  for await (const chunk of client.stream(request)) chunks.push(chunk);
  return chunks;
}

const userOnly = [{ role: 'user' as const, content: 'hello' }];

describe('mid-stream aborts and remaining fallbacks', () => {
  it('covers anthropic assistant messages with text and no tools', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: unknown[] };
      expect(body.messages).toHaveLength(1);
      expect(body.messages[0]).toMatchObject({ role: 'assistant' });
      return emptyStream();
    });
    const client = new AnthropicClient(
      anthropic,
      { kind: 'api-key', apiKey: 'sk-ant-x-123' },
      fetchMock,
    );
    const chunks = await collect(
      client,
      requestWith([{ role: 'assistant', content: 'plain text' }], 'claude-sonnet-5-6'),
    );
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('normalises empty-string tool arguments for anthropic history', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: Array<Record<string, unknown>> }>;
      };
      const assistant = body.messages.find(
        (message) => message.content?.[0]?.['type'] === 'tool_use',
      );
      expect(assistant).toBeDefined();
      return emptyStream();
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
          { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'bash', arguments: '' }] },
          { role: 'user', content: 'go' },
        ],
        'claude-sonnet-5-6',
      ),
    );
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('makes a fresh request for the second Z.AI call', async () => {
    const fetchImpl = vi.fn(async () => {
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
    for (let index = 0; index < 2; index += 1) {
      await collect(client, requestWith(userOnly, 'glm-5.4'));
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('surfaces fetch failures for Z.AI', async () => {
    const fetchImpl = vi.fn(async () => Promise.reject(new Error('sdk hard fail')));
    const client = new ZaiLLMClient(zai, { kind: 'api-key', apiKey: 'test-key' }, fetchImpl);
    await expect(collect(client, requestWith(userOnly, 'glm-5.4'))).rejects.toThrow(
      /sdk hard fail/,
    );
  });

  it('aborts retry backoffs promptly without another attempt', async () => {
    const rateLimited = () =>
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 }),
      );
    const run = async (client: LLMClient, fetchMock: ReturnType<typeof rateLimited>) => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        const promise = collect(client, {
          ...requestWith(userOnly),
          signal: controller.signal,
        });
        const rejection = expect(promise).rejects.toThrow('Aborted');
        // Land inside the 400ms first backoff (fake time, no wall clock),
        // then abort: settlement must follow the abort without advancing
        // the remaining backoff.
        await vi.advanceTimersByTimeAsync(60);
        controller.abort();
        await rejection;
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    };

    const anthropicFetch = rateLimited();
    await run(
      new AnthropicClient(
        anthropic,
        { kind: 'api-key', apiKey: 'k' },
        anthropicFetch as unknown as typeof fetch,
      ),
      anthropicFetch,
    );
    const zaiFetch = rateLimited();
    await run(
      new ZaiLLMClient(zai, { kind: 'api-key', apiKey: 'k' }, zaiFetch as unknown as typeof fetch),
      zaiFetch,
    );
  });
});

function emptyStream(): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"type":"message_stop"}\n\n'));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

describe('abort observed between buffered payloads', () => {
  function twoFrameStream(first: unknown, second: unknown): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(second)}\n\n`),
        );
        controller.close();
      },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  }

  it('openai-compatible throws Aborted when the signal fires after the first payload', async () => {
    const { OpenAICompatibleClient } = await import('@/lib/agent/llm');
    const deepseek = requireProviderPreset('deepseek');
    const controller = new AbortController();
    const fetchMock = vi.fn(async () =>
      twoFrameStream(
        { choices: [{ delta: { content: 'Hel' } }] },
        { choices: [{ delta: { content: 'lo' } }] },
      ),
    );
    const client = new OpenAICompatibleClient(
      deepseek,
      { kind: 'api-key', apiKey: 'sk-test-key-123' },
      fetchMock as unknown as typeof fetch,
    );
    const request: LLMRequest = {
      model: 'deepseek-flash',
      messages: userOnly,
      tools: [],
      signal: controller.signal,
    };
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const chunk of client.stream(request)) {
          if (chunk.type === 'text') {
            seen.push(chunk.delta);
            controller.abort();
          }
        }
      })(),
    ).rejects.toThrow('Aborted');
    expect(seen).toEqual(['Hel']);
  });

  it('openai-responses throws Aborted when the signal fires after the first payload', async () => {
    const { OpenAIResponsesClient } = await import('@/lib/agent/llm');
    const openai = requireProviderPreset('openai');
    const controller = new AbortController();
    const fetchMock = vi.fn(async () =>
      twoFrameStream(
        { type: 'response.output_text.delta', delta: 'Hel' },
        { type: 'response.output_text.delta', delta: 'lo' },
      ),
    );
    const client = new OpenAIResponsesClient(
      openai,
      { kind: 'api-key', apiKey: 'sk-test' },
      fetchMock as unknown as typeof fetch,
    );
    const request: LLMRequest = {
      model: 'gpt-6.2-sol',
      messages: userOnly,
      tools: [
        {
          type: 'function',
          function: { name: 'bash', description: 'run', parameters: { type: 'object' } },
        },
      ],
      signal: controller.signal,
    };
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const chunk of client.stream(request)) {
          if (chunk.type === 'text') {
            seen.push(chunk.delta);
            controller.abort();
          }
        }
      })(),
    ).rejects.toThrow('Aborted');
    expect(seen).toEqual(['Hel']);
  });
});
