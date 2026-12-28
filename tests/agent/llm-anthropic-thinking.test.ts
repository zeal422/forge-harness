import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AnthropicClient } from '@/lib/agent/llm';
import type { LLMChunk, LLMRequest } from '@/lib/agent/types';
import { requireProviderPreset } from '@/lib/providers/registry';

const preset = requireProviderPreset('anthropic');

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

const BASH_PROVIDER_TOOL = {
  type: 'function' as const,
  function: { name: 'bash', description: 'run', parameters: { type: 'object' } },
};
const BASH_TOOL = { name: 'bash', description: 'run', input_schema: { type: 'object' } };

function expectedPrefixHash(
  model: string,
  system: string,
  tools: unknown[],
  messages: unknown[],
): string {
  return createHash('sha256')
    .update(JSON.stringify({ model, system, tools, messages }))
    .digest('hex');
}

interface CapturedBody {
  model: string;
  system?: string;
  tools: unknown[];
  messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
}

async function sendBody(
  messages: LLMRequest['messages'],
  overrides: { model?: string; tools?: LLMRequest['tools'] } = {},
): Promise<CapturedBody> {
  let body: CapturedBody | undefined;
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as CapturedBody;
    return sseResponse([{ type: 'message_start', message: { usage: { input_tokens: 1 } } }]);
  });
  const client = new AnthropicClient(
    preset,
    { kind: 'api-key', apiKey: 'sk-ant-test-key' },
    fetchMock as unknown as typeof fetch,
  );
  for await (const _chunk of client.stream({
    model: overrides.model ?? 'claude-sonnet-5-6',
    messages,
    tools: overrides.tools ?? [BASH_PROVIDER_TOOL],
    signal: new AbortController().signal,
  })) {
    // Drain the stub stream; assertions read the captured request body.
  }
  return body!;
}

const frameText = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`;

// One completed thinking block (start, deltas, stop) at the given index.
function thinkingCompletionEvents(index: number): unknown[] {
  return [
    {
      type: 'content_block_start',
      index,
      content_block: { type: 'thinking', thinking: 'plan hard', signature: 'sig-abc' },
    },
    { type: 'content_block_stop', index },
  ];
}

function textBlockEvents(index: number, text: string): unknown[] {
  return [
    { type: 'content_block_start', index, content_block: { type: 'text' } },
    { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index },
  ];
}

async function collectUntilThrow(
  client: AnthropicClient,
  signal?: AbortSignal,
): Promise<{ chunks: LLMChunk[]; error: unknown }> {
  const chunks: LLMChunk[] = [];
  let error: unknown;
  try {
    for await (const chunk of client.stream({
      model: 'claude-sonnet-5-6',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [BASH_PROVIDER_TOOL],
      signal: signal ?? new AbortController().signal,
    })) {
      chunks.push(chunk);
    }
  } catch (caught) {
    error = caught;
  }
  return { chunks, error };
}

// Delivers one frame per pull and aborts right after the given pull. The
// aborted pull's frame still reaches the reader, so the client hits its
// aborted check on that payload instead of racing stream cancellation.
function gatedAbortResponse(
  frames: string[],
  abortAfterPull: number,
  controller: AbortController,
): Response {
  const encoder = new TextEncoder();
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(streamController) {
      pulls += 1;
      const frame = frames[pulls - 1];
      if (frame !== undefined) streamController.enqueue(encoder.encode(frame));
      if (pulls === abortAfterPull) controller.abort();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

function thinkingTypes(body: CapturedBody): string[] {
  return body.messages.flatMap((message) =>
    message.content
      .filter((block) => block.type === 'thinking' || block.type === 'redacted_thinking')
      .map((block) => String(block.type)),
  );
}

describe('Anthropic thinking prefix binding', () => {
  it('replays signed blocks only under the same request prefix', async () => {
    const probe = await sendBody([
      { role: 'system', content: 'todos A' },
      { role: 'user', content: 'hello' },
    ]);
    const hash = expectedPrefixHash('claude-sonnet-5-6', 'todos A', [BASH_TOOL], probe.messages);
    const body = await sendBody([
      { role: 'system', content: 'todos A' },
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: 'working',
        thinkingBlocks: [
          {
            type: 'thinking',
            thinking: 'plan hard',
            signature: 'sig-abc',
            afterBlocks: 0,
            prefixHash: hash,
          },
        ],
        toolCalls: [{ id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' }],
      },
      { role: 'tool', toolCallId: 'call-1', name: 'bash', content: 'file.txt' },
    ]);
    expect(body.messages[1]!.content).toEqual([
      { type: 'thinking', thinking: 'plan hard', signature: 'sig-abc' },
      { type: 'text', text: 'working' },
      { type: 'tool_use', id: 'call-1', name: 'bash', input: { command: 'ls' } },
    ]);
    expect(JSON.stringify(body)).not.toContain(hash);
  });

  it('drops all thinking blocks whole when the prefix changed in any way', async () => {
    const probe = await sendBody([
      { role: 'system', content: 'todos A' },
      { role: 'user', content: 'hello' },
    ]);
    const hash = expectedPrefixHash('claude-sonnet-5-6', 'todos A', [BASH_TOOL], probe.messages);
    const turn = (prefixHash: string) => ({
      role: 'assistant' as const,
      content: 'working',
      thinkingBlocks: [
        {
          type: 'thinking' as const,
          thinking: 'plan hard',
          signature: 'sig-abc',
          afterBlocks: 0,
          prefixHash,
        },
      ],
      toolCalls: [{ id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' }],
    });
    const tool = { role: 'tool' as const, toolCallId: 'call-1', name: 'bash', content: 'file.txt' };

    const changedSystem = await sendBody([
      { role: 'system', content: 'todos B' },
      { role: 'user', content: 'hello' },
      turn(hash),
      tool,
    ]);
    expect(thinkingTypes(changedSystem)).toEqual([]);

    const changedTools = await sendBody(
      [
        { role: 'system', content: 'todos A' },
        { role: 'user', content: 'hello' },
        turn(hash),
        tool,
      ],
      {
        tools: [
          BASH_PROVIDER_TOOL,
          {
            type: 'function',
            function: { name: 'read_file', description: 'read', parameters: { type: 'object' } },
          },
        ],
      },
    );
    expect(thinkingTypes(changedTools)).toEqual([]);

    const changedModel = await sendBody(
      [
        { role: 'system', content: 'todos A' },
        { role: 'user', content: 'hello' },
        turn(hash),
        tool,
      ],
      { model: 'claude-haiku-5-5' },
    );
    expect(thinkingTypes(changedModel)).toEqual([]);

    const changedEarlier = await sendBody([
      { role: 'system', content: 'todos A' },
      { role: 'user', content: 'hello changed' },
      turn(hash),
      tool,
    ]);
    expect(thinkingTypes(changedEarlier)).toEqual([]);
  });

  it('drops mixed or partially hashed block sets whole', async () => {
    const probe = await sendBody([
      { role: 'system', content: 'todos A' },
      { role: 'user', content: 'hello' },
    ]);
    const hash = expectedPrefixHash('claude-sonnet-5-6', 'todos A', [BASH_TOOL], probe.messages);
    const tool = { role: 'tool' as const, toolCallId: 'call-1', name: 'bash', content: 'file.txt' };
    const base = [
      { role: 'system' as const, content: 'todos A' },
      { role: 'user' as const, content: 'hello' },
    ];
    const mixed = await sendBody([
      ...base,
      {
        role: 'assistant',
        content: 'working',
        thinkingBlocks: [
          {
            type: 'thinking' as const,
            thinking: 't1',
            signature: 's1',
            afterBlocks: 0,
            prefixHash: hash,
          },
          {
            type: 'thinking' as const,
            thinking: 't2',
            signature: 's2',
            afterBlocks: 0,
            prefixHash: 'f'.repeat(64),
          },
        ],
        toolCalls: [{ id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' }],
      },
      tool,
    ]);
    expect(thinkingTypes(mixed)).toEqual([]);

    const partial = await sendBody([
      ...base,
      {
        role: 'assistant',
        content: 'working',
        thinkingBlocks: [
          {
            type: 'thinking' as const,
            thinking: 't1',
            signature: 's1',
            afterBlocks: 0,
            prefixHash: hash,
          },
          { type: 'thinking' as const, thinking: 't2', signature: 's2', afterBlocks: 0 },
        ],
        toolCalls: [{ id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' }],
      },
      tool,
    ]);
    expect(thinkingTypes(partial)).toEqual([]);
  });

  it('drops later turns too when an earlier stale drop changes their prefix', async () => {
    const probe = await sendBody([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'q1' },
    ]);
    const hash1 = expectedPrefixHash('claude-sonnet-5-6', 'sys', [BASH_TOOL], probe.messages);
    const turn2Prefix = [
      { role: 'user', content: [{ type: 'text', text: 'q1' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 't1', signature: 's1' },
          { type: 'tool_use', id: 'call-1', name: 'bash', input: { command: 'ls' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'out1' }] },
    ];
    const hash2 = expectedPrefixHash('claude-sonnet-5-6', 'sys', [BASH_TOOL], turn2Prefix);
    const history = (firstHash: string) => [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'q1' },
      {
        role: 'assistant' as const,
        content: '',
        thinkingBlocks: [
          {
            type: 'thinking' as const,
            thinking: 't1',
            signature: 's1',
            afterBlocks: 0,
            prefixHash: firstHash,
          },
        ],
        toolCalls: [{ id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' }],
      },
      { role: 'tool' as const, toolCallId: 'call-1', name: 'bash', content: 'out1' },
      {
        role: 'assistant' as const,
        content: '',
        thinkingBlocks: [
          {
            type: 'thinking' as const,
            thinking: 't2',
            signature: 's2',
            afterBlocks: 0,
            prefixHash: hash2,
          },
        ],
        toolCalls: [{ id: 'call-2', name: 'bash', arguments: '{"command":"pwd"}' }],
      },
      { role: 'tool' as const, toolCallId: 'call-2', name: 'bash', content: 'out2' },
    ];

    const preserved = await sendBody(history(hash1));
    expect(thinkingTypes(preserved)).toEqual(['thinking', 'thinking']);

    const stale = await sendBody(history('0'.repeat(64)));
    expect(thinkingTypes(stale)).toEqual([]);
    expect(stale.messages[1]!.content).toEqual([
      { type: 'tool_use', id: 'call-1', name: 'bash', input: { command: 'ls' } },
    ]);
  });
});

describe('Anthropic buffered thinking flush on failure', () => {
  const clientWith = (fetchImpl: typeof fetch): AnthropicClient =>
    new AnthropicClient(preset, { kind: 'api-key', apiKey: 'sk-ant-test-key' }, fetchImpl);

  it('emits a completed block before throwing on a stream error event', async () => {
    const client = clientWith(
      vi.fn(async () =>
        sseResponse([
          { type: 'message_start', message: { usage: { input_tokens: 3 } } },
          ...thinkingCompletionEvents(0),
          { type: 'error', error: { message: 'socket broke' } },
        ]),
      ) as unknown as typeof fetch,
    );
    const { chunks, error } = await collectUntilThrow(client);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('socket broke');
    const blocks = chunks.flatMap((chunk) =>
      chunk.type === 'thinking_block' ? [chunk.block] : [],
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: 'thinking',
      thinking: 'plan hard',
      signature: 'sig-abc',
      afterBlocks: 0,
      prefixHash: expect.any(String),
    });
  });

  it('emits a completed block before throwing Aborted on abort', async () => {
    const controller = new AbortController();
    const frames = [
      frameText({ type: 'message_start', message: { usage: { input_tokens: 3 } } }),
      ...thinkingCompletionEvents(0).map(frameText),
      frameText({
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'partial' },
      }),
      frameText({
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: ' more' },
      }),
    ];
    const client = clientWith(
      vi.fn(async () =>
        gatedAbortResponse(frames, frames.length, controller),
      ) as unknown as typeof fetch,
    );
    const { chunks, error } = await collectUntilThrow(client, controller.signal);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Aborted');
    const blocks = chunks.flatMap((chunk) =>
      chunk.type === 'thinking_block' ? [chunk.block] : [],
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ thinking: 'plan hard', signature: 'sig-abc' });
  });

  it('withholds buffered blocks on error when the turn had two text blocks', async () => {
    const client = clientWith(
      vi.fn(async () =>
        sseResponse([
          ...textBlockEvents(0, 'A'),
          ...textBlockEvents(1, 'B'),
          ...thinkingCompletionEvents(2),
          { type: 'error', error: { message: 'socket broke' } },
        ]),
      ) as unknown as typeof fetch,
    );
    const { chunks, error } = await collectUntilThrow(client);
    expect((error as Error).message).toContain('socket broke');
    expect(chunks.filter((chunk) => chunk.type === 'thinking_block')).toEqual([]);
    expect(chunks.flatMap((chunk) => (chunk.type === 'text' ? [chunk.delta] : []))).toEqual([
      'A',
      'B',
    ]);
  });

  it('retries a retryable failure after buffered thinking without emitting it', async () => {
    let calls = 0;
    const client = clientWith(
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return sseResponse([
            ...thinkingCompletionEvents(0),
            { type: 'error', error: { message: 'timeout broke' } },
          ]);
        }
        return sseResponse([
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'back' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
          { type: 'message_stop' },
        ]);
      }) as unknown as typeof fetch,
    );
    const chunks: LLMChunk[] = [];
    for await (const chunk of client.stream({
      model: 'claude-sonnet-5-6',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [BASH_PROVIDER_TOOL],
      signal: new AbortController().signal,
    })) {
      chunks.push(chunk);
    }
    expect(calls).toBe(2);
    // The first attempt's block is discarded with the attempt, not replayed.
    expect(chunks.filter((chunk) => chunk.type === 'thinking_block')).toEqual([]);
    expect(chunks.flatMap((chunk) => (chunk.type === 'text' ? [chunk.delta] : []))).toEqual([
      'back',
    ]);
  });

  it('gives up after the final attempt on repeated retryable HTTP failures', async () => {
    let calls = 0;
    const client = clientWith(
      vi.fn(async () => {
        calls += 1;
        return new Response('slow down', { status: 429 });
      }) as unknown as typeof fetch,
    );
    const { chunks, error } = await collectUntilThrow(client);
    expect(calls).toBe(3);
    expect(chunks).toEqual([]);
    expect((error as Error).message).toContain('429');
  });
});
