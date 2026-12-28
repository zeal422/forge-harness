import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZaiLLMClient, type ProviderAuth } from '@/lib/agent/llm';
import { stripImagesToNote } from '@/lib/agent/llm/zai';
import { requireProviderPreset } from '@/lib/providers/registry';
import type { LLMChunk, LLMRequest } from '@/lib/agent/types';

const zai = requireProviderPreset('zai');
const AUTH: ProviderAuth = { kind: 'api-key', apiKey: 'test-key' };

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

function hangingResponse(): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"par"}}]}\n\n'));
      // Never closes; the abort path must cancel the reader.
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

function makeRequest(): LLMRequest {
  return {
    model: 'glm-5.4',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello world' },
    ],
    tools: [],
    signal: new AbortController().signal,
  };
}

async function collect(client: ZaiLLMClient, request: LLMRequest): Promise<LLMChunk[]> {
  const chunks: LLMChunk[] = [];
  for await (const chunk of client.stream(request)) chunks.push(chunk);
  return chunks;
}

beforeEach(() => {
  delete process.env.HARNESS_THINKING;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('ZaiLLMClient', () => {
  it('streams text, tool calls and usage over the chat completions endpoint', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedInit = init;
      return sseResponse([
        { choices: [{ delta: { role: 'assistant', content: 'Hi ' } }] },
        { choices: [{ delta: { content: 'there' } }] },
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
        {
          choices: [{ finish_reason: 'tool_calls', delta: {} }],
          usage: { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30 },
        },
      ]);
    });
    const client = new ZaiLLMClient(zai, AUTH, fetchImpl);
    const chunks = await collect(client, makeRequest());
    expect(chunks.slice(0, 2)).toEqual([
      { type: 'text', delta: 'Hi ' },
      { type: 'text', delta: 'there' },
    ]);
    expect(chunks.at(-3)).toMatchObject({
      type: 'tool_call',
      call: { id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' },
    });
    expect(chunks.at(-2)).toMatchObject({
      type: 'usage',
      usage: { promptTokens: 21, completionTokens: 9, totalTokens: 30 },
    });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' });
    expect(capturedUrl).toBe('https://api.z.ai/api/paas/v4/chat/completions');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-key');
    const body = JSON.parse(String(capturedInit?.body)) as {
      stream: boolean;
      model: string;
      thinking: { type: string };
    };
    expect(body.stream).toBe(true);
    expect(body.model).toBe('glm-5.4');
    expect(body.thinking).toEqual({ type: 'disabled' });
  });

  it('sends enabled thinking when the environment toggle asks for it', async () => {
    vi.stubEnv('HARNESS_THINKING', 'enabled');
    let capturedBody: { thinking?: { type: string } } = {};
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as { thinking?: { type: string } };
      return sseResponse([{ choices: [{ delta: { content: 'ok' } }] }]);
    });
    const client = new ZaiLLMClient(zai, AUTH, fetchImpl);
    await collect(client, makeRequest());
    expect(capturedBody.thinking).toEqual({ type: 'enabled' });
  });

  it('keeps the thinking toggle while preserving streamed reasoning_content', async () => {
    let capturedBody: { thinking?: { type: string }; messages?: Array<Record<string, unknown>> } =
      {};
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body));
      return sseResponse([
        { choices: [{ delta: { reasoning_content: 'glm thought' } }] },
        { choices: [{ delta: { content: 'ok' } }] },
      ]);
    });
    const client = new ZaiLLMClient(zai, AUTH, fetchImpl);
    const chunks = await collect(client, makeRequest());
    expect(chunks[0]).toEqual({ type: 'reasoning', delta: 'glm thought' });
    // The toggle is untouched, and nothing provided means nothing echoed.
    expect(capturedBody.thinking).toEqual({ type: 'disabled' });
    expect(capturedBody.messages![0]).not.toHaveProperty('reasoning_content');
  });

  it('retries rate limits and keeps yielding after them', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response('slow down', { status: 500 });
      return sseResponse([{ choices: [{ delta: { content: 'recovered' } }] }]);
    });
    const client = new ZaiLLMClient(zai, AUTH, fetchImpl);
    const chunks = await collect(client, makeRequest());
    expect(chunks[0]).toEqual({ type: 'text', delta: 'recovered' });
    expect(calls).toBe(2);
  });

  it('throws when the stream carries an error event instead of failing silently', async () => {
    const fetchImpl = vi.fn(async () =>
      sseResponse([
        { choices: [{ delta: { content: 'partial' } }] },
        { error: { message: 'upstream exploded' } },
        { choices: [{ delta: { content: 'more text' } }] },
      ]),
    );
    const client = new ZaiLLMClient(zai, AUTH, fetchImpl);
    await expect(collect(client, makeRequest())).rejects.toThrow(/upstream exploded/);
  });

  it('uses the generic message when an error payload carries no text', async () => {
    const fetchImpl = vi.fn(async () => sseResponse([{ error: { message: '' } }]));
    const client = new ZaiLLMClient(zai, AUTH, fetchImpl);
    await expect(collect(client, makeRequest())).rejects.toThrow(
      'The model endpoint returned an error.',
    );
  });

  it('finishes empty for non-SSE JSON bodies', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'not a stream' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    const client = new ZaiLLMClient(zai, AUTH, fetchImpl);
    const chunks = await collect(client, makeRequest());
    expect(chunks.some((chunk) => chunk.type === 'text')).toBe(false);
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('does not retry permanent failures', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    const client = new ZaiLLMClient(zai, AUTH, fetchImpl);
    await expect(collect(client, makeRequest())).rejects.toThrow(/invalid api key/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('surfaces fetch failures and stays usable on the next call', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error('auth rejected'))
      .mockResolvedValueOnce(sseResponse([{ choices: [{ delta: { content: 'back' } }] }]));
    const client = new ZaiLLMClient(zai, AUTH, fetchImpl as typeof fetch);
    await expect(collect(client, makeRequest())).rejects.toThrow(
      'LLM request failed: auth rejected',
    );
    const chunks = await collect(client, makeRequest());
    expect(chunks[0]).toEqual({ type: 'text', delta: 'back' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('aborts a hanging stream when the caller aborts', async () => {
    const fetchImpl = vi.fn(async () => hangingResponse());
    const controller = new AbortController();
    const client = new ZaiLLMClient(zai, AUTH, fetchImpl);
    const request = makeRequest();
    request.signal = controller.signal;
    const expectation = expect(collect(client, request)).rejects.toThrow(/Aborted/);
    setTimeout(() => controller.abort(), 30);
    await expectation;
  });

  it('estimates prompt tokens when usage is missing', async () => {
    const fetchImpl = vi.fn(async () =>
      sseResponse([{ choices: [{ delta: { content: 'answer' } }] }]),
    );
    const client = new ZaiLLMClient(zai, AUTH, fetchImpl);
    const chunks = await collect(client, makeRequest());
    expect(chunks.at(-2)).toMatchObject({ type: 'usage', usage: { promptTokens: 4 } });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('rewrites image attachments into the text-only request body', async () => {
    let capturedBody: { messages?: Array<{ content?: unknown }> } = {};
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as {
        messages?: Array<{ content?: unknown }>;
      };
      return sseResponse([{ choices: [{ delta: { content: 'noted' } }] }]);
    });
    const client = new ZaiLLMClient(zai, AUTH, fetchImpl);
    const request = makeRequest();
    request.messages = [
      { role: 'user', content: 'look', images: [{ mediaType: 'image/png', data: 'aGk=' }] },
    ];
    const chunks = await collect(client, request);
    expect(chunks[0]).toEqual({ type: 'text', delta: 'noted' });
    expect(String(capturedBody.messages?.[0]?.content)).toContain('attached 1 image');
    expect(JSON.stringify(capturedBody)).not.toContain('image_url');
  });
});

describe('stripImagesToNote', () => {
  it('leaves non-user messages and image-free user messages untouched', () => {
    const assistant = { role: 'assistant' as const, content: 'hi' };
    expect(stripImagesToNote(assistant)).toBe(assistant);
    const user = { role: 'user' as const, content: 'hi' };
    expect(stripImagesToNote(user)).toBe(user);
  });

  it('rewrites attached images into a visible note with correct plurals', () => {
    const image = { mediaType: 'image/png' as const, data: 'aGk=' };
    const one = stripImagesToNote({ role: 'user', content: 'look', images: [image] });
    expect(one.images).toBeUndefined();
    expect(one.content).toContain('1 image,');
    const two = stripImagesToNote({ role: 'user', content: 'look', images: [image, image] });
    expect(two.content).toContain('2 images,');
  });
});
