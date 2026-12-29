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

function makeRequest(): LLMRequest {
  return {
    model: 'claude-sonnet-5-6',
    messages: [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' }],
      },
      { role: 'tool', toolCallId: 'call-1', name: 'bash', content: 'file.txt' },
    ],
    tools: [
      {
        type: 'function',
        function: { name: 'bash', description: 'run', parameters: { type: 'object' } },
      },
    ],
    signal: new AbortController().signal,
  };
}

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

async function collect(client: AnthropicClient, request: LLMRequest): Promise<LLMChunk[]> {
  const chunks: LLMChunk[] = [];
  for await (const chunk of client.stream(request)) chunks.push(chunk);
  return chunks;
}

describe('AnthropicClient', () => {
  it('maps Forge history to the Messages API and streams the response', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://api.anthropic.com/v1/messages');
      const headers = new Headers(init?.headers);
      expect(headers.get('x-api-key')).toBe('sk-ant-test-key');
      expect(headers.get('anthropic-version')).toBe('2023-06-01');
      const body = JSON.parse(String(init?.body)) as {
        system?: string;
        max_tokens: number;
        stream: boolean;
        messages: Array<{
          role: string;
          content: Array<Record<string, unknown>>;
        }>;
        tools: Array<{ name: string; input_schema: unknown }>;
        tool_choice: { type: string };
      };
      expect(body.system).toBe('system prompt');
      expect(body.max_tokens).toBe(8192);
      expect(body.stream).toBe(true);
      expect(body.tool_choice).toEqual({ type: 'auto' });
      expect(body.tools[0]).toEqual({
        name: 'bash',
        description: 'run',
        input_schema: { type: 'object' },
      });
      // Roles alternate: user, assistant (tool_use), user (tool_result).
      expect(body.messages).toHaveLength(3);
      expect(body.messages[0]!.role).toBe('user');
      expect(body.messages[0]!.content).toEqual([{ type: 'text', text: 'hello' }]);
      expect(body.messages[1]!.role).toBe('assistant');
      expect(body.messages[1]!.content).toEqual([
        { type: 'tool_use', id: 'call-1', name: 'bash', input: { command: 'ls' } },
      ]);
      expect(body.messages[2]!.role).toBe('user');
      expect(body.messages[2]!.content).toEqual([
        { type: 'tool_result', tool_use_id: 'call-1', content: 'file.txt' },
      ]);
      return sseResponse([
        { type: 'message_start', message: { usage: { input_tokens: 42 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi ' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'there' } },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'call-9', name: 'edit_file' },
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"path":"a' },
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '.txt"}' },
        },
        {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 17 },
        },
        { type: 'message_stop' },
      ]);
    });
    const client = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());

    const text = chunks
      .filter((chunk) => chunk.type === 'text')
      .map((chunk) => (chunk as { delta: string }).delta);
    expect(text).toEqual(['Hi ', 'there']);
    const call = chunks.find((chunk) => chunk.type === 'tool_call') as {
      call: { id: string; name: string; arguments: string };
    };
    expect(call.call).toEqual({ id: 'call-9', name: 'edit_file', arguments: '{"path":"a.txt"}' });
    expect(chunks.at(-2)).toMatchObject({
      type: 'usage',
      usage: { promptTokens: 42, completionTokens: 17, totalTokens: 59 },
    });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' });
  });

  it('captures thinking and redacted_thinking blocks in streamed order', async () => {
    let captured: CapturedBody | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body)) as CapturedBody;
      return sseResponse([
        { type: 'message_start', message: { usage: { input_tokens: 42 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'plan ' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'hard' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'sig-abc' },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'text' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'working' } },
        { type: 'content_block_stop', index: 1 },
        {
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'redacted_thinking', data: 'opaque-blob' },
        },
        { type: 'content_block_stop', index: 2 },
        {
          type: 'content_block_start',
          index: 3,
          content_block: { type: 'tool_use', id: 'call-9', name: 'bash' },
        },
        {
          type: 'content_block_delta',
          index: 3,
          delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' },
        },
        { type: 'content_block_stop', index: 3 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
        { type: 'message_stop' },
      ]);
    });
    const client = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    const expectedHash = expectedPrefixHash(
      captured!.model,
      captured!.system ?? '',
      captured!.tools,
      captured!.messages,
    );
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(chunks.filter((chunk) => chunk.type === 'thinking_block')).toEqual([
      {
        type: 'thinking_block',
        block: {
          type: 'thinking',
          thinking: 'plan hard',
          signature: 'sig-abc',
          afterBlocks: 0,
          prefixHash: expectedHash,
        },
      },
      {
        type: 'thinking_block',
        block: {
          type: 'redacted_thinking',
          data: 'opaque-blob',
          afterBlocks: 1,
          prefixHash: expectedHash,
        },
      },
    ]);
    expect(chunks.find((chunk) => chunk.type === 'tool_call')).toMatchObject({
      call: { id: 'call-9', name: 'bash', arguments: '{"command":"ls"}' },
    });
  });

  it('withholds buffered thinking when the turn streamed more than one text block', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { type: 'message_start', message: { usage: { input_tokens: 3 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'A' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'text' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'B' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'content_block_start', index: 2, content_block: { type: 'citations' } },
        { type: 'content_block_stop', index: 2 },
        {
          type: 'content_block_start',
          index: 3,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        },
        {
          type: 'content_block_delta',
          index: 3,
          delta: { type: 'thinking_delta', thinking: 'plan hard' },
        },
        {
          type: 'content_block_delta',
          index: 3,
          delta: { type: 'signature_delta', signature: 'sig-abc' },
        },
        { type: 'content_block_stop', index: 3 },
        {
          type: 'content_block_start',
          index: 4,
          content_block: { type: 'tool_use', id: 'call-9', name: 'bash' },
        },
        {
          type: 'content_block_delta',
          index: 4,
          delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' },
        },
        { type: 'content_block_stop', index: 4 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
        { type: 'message_stop' },
      ]),
    );
    const client = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    // Reconstruction merges the two text blocks into one content string,
    // so the signed set is withheld rather than replayed after a merge.
    expect(chunks.filter((chunk) => chunk.type === 'thinking_block')).toEqual([]);
    expect(
      chunks
        .filter((chunk) => chunk.type === 'text')
        .map((chunk) => (chunk.type === 'text' ? chunk.delta : '')),
    ).toEqual(['A', 'B']);
    expect(chunks.find((chunk) => chunk.type === 'tool_call')).toMatchObject({
      call: { id: 'call-9', name: 'bash', arguments: '{"command":"ls"}' },
    });
  });

  it('yields buffered thinking unchanged for a single text block turn', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { type: 'message_start', message: { usage: { input_tokens: 3 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'only' } },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'thinking', thinking: 'plan hard', signature: 'sig-abc' },
        },
        { type: 'content_block_stop', index: 1 },
        {
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'redacted_thinking', data: 'opaque-blob' },
        },
        { type: 'content_block_stop', index: 2 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
        { type: 'message_stop' },
      ]),
    );
    const client = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    const blocks = chunks.flatMap((chunk) =>
      chunk.type === 'thinking_block' ? [chunk.block] : [],
    );
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({
      type: 'thinking',
      thinking: 'plan hard',
      signature: 'sig-abc',
      afterBlocks: 1,
    });
    expect(blocks[1]).toMatchObject({ type: 'redacted_thinking', data: 'opaque-blob' });
    expect(blocks[0]).toMatchObject({ prefixHash: expect.any(String) });
  });

  it('replays thinking blocks unchanged in original order and never sends a thinking parameter', async () => {
    let capturedBody: Record<string, unknown> = {};
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse([{ type: 'message_start', message: { usage: { input_tokens: 1 } } }]);
    });
    const client = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      fetchMock as unknown as typeof fetch,
    );
    const request = makeRequest();
    request.messages = [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: 'working',
        reasoningContent: 'deepseek-field-must-not-appear',
        thinkingBlocks: [
          { type: 'thinking', thinking: 'plan hard', signature: 'sig-abc', afterBlocks: 0 },
          { type: 'redacted_thinking', data: 'opaque-blob', afterBlocks: 1 },
          { type: 'thinking', thinking: '', signature: 'onlysig', afterBlocks: 99 },
        ],
        toolCalls: [{ id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' }],
      },
      { role: 'tool', toolCallId: 'call-1', name: 'bash', content: 'file.txt' },
    ];
    await collect(client, request);
    expect(capturedBody).not.toHaveProperty('thinking');
    expect(JSON.stringify(capturedBody)).not.toContain('deepseek-field-must-not-appear');
    const messages = capturedBody.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    expect(messages[1]!.content).toEqual([
      { type: 'thinking', thinking: 'plan hard', signature: 'sig-abc' },
      { type: 'text', text: 'working' },
      { type: 'redacted_thinking', data: 'opaque-blob' },
      { type: 'tool_use', id: 'call-1', name: 'bash', input: { command: 'ls' } },
      { type: 'thinking', thinking: '', signature: 'onlysig' },
    ]);
  });

  it('tolerates malformed frames, payload-less thinking deltas, orphan indexes, and no auth', async () => {
    const headersSeen: Headers[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      headersSeen.push(new Headers(init?.headers));
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const frame = (line: string) => controller.enqueue(encoder.encode(`${line}\n\n`));
          frame('data: not-json');
          frame(
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}',
          );
          frame('data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta"}}');
          frame(
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta"}}',
          );
          frame(
            'data: {"type":"content_block_delta","index":9,"delta":{"type":"thinking_delta","thinking":"orphan"}}',
          );
          frame(
            'data: {"type":"content_block_delta","index":9,"delta":{"type":"signature_delta","signature":"orphansig"}}',
          );
          frame(
            'data: {"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{\\"x\\":1}"}}',
          );
          frame(
            'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"late"}}',
          );
          frame(
            'data: {"type":"content_block_delta","delta":{"type":"signature_delta","signature":"sig"}}',
          );
          frame(
            'data: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking"}}',
          );
          frame('data: {"type":"content_block_stop","index":1}');
          frame('data: {"type":"content_block_stop","index":0}');
          frame('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}');
          frame('data: {"type":"message_stop"}');
          controller.close();
        },
      });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const client = new AnthropicClient(
      preset,
      { kind: 'none' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    expect(headersSeen[0]!.get('Authorization')).toBeNull();
    expect(headersSeen[0]!.get('x-api-key')).toBeNull();
    expect(chunks.filter((chunk) => chunk.type === 'thinking_block')).toEqual([
      {
        type: 'thinking_block',
        block: {
          type: 'redacted_thinking',
          data: '',
          afterBlocks: 0,
          prefixHash: expect.any(String),
        },
      },
      {
        type: 'thinking_block',
        block: {
          type: 'thinking',
          thinking: 'late',
          signature: 'sig',
          afterBlocks: 0,
          prefixHash: expect.any(String),
        },
      },
    ]);
    expect(chunks.find((chunk) => chunk.type === 'text')).toEqual({ type: 'text', delta: 'hi' });
  });

  it('uses a Bearer token for OAuth credentials', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer oauth-token-123');
      expect(headers.get('x-api-key')).toBeNull();
      return sseResponse([
        { type: 'message_start', message: { usage: { input_tokens: 1 } } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hey' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      ]);
    });
    const client = new AnthropicClient(
      preset,
      { kind: 'oauth', accessToken: 'oauth-token-123' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    expect(chunks[0]).toEqual({ type: 'text', delta: 'hey' });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'end_turn' });
  });

  it('throws on in-stream errors and maps max_tokens stop reasons', async () => {
    const failing = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      vi.fn(async () =>
        sseResponse([{ type: 'error', error: { message: 'overloaded' } }]),
      ) as unknown as typeof fetch,
    );
    await expect(collect(failing, makeRequest())).rejects.toThrow(/overloaded/);

    const maxTokens = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      vi.fn(async () =>
        sseResponse([
          { type: 'message_start', message: { usage: { input_tokens: 5 } } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'cut' } },
          {
            type: 'message_delta',
            delta: { stop_reason: 'max_tokens' },
            usage: { output_tokens: 1 },
          },
        ]),
      ) as unknown as typeof fetch,
    );
    const chunks = await collect(maxTokens, makeRequest());
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'length' });
    expect(chunks.at(-2)).toMatchObject({
      type: 'usage',
      usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6 },
    });
  });

  it('retries retryable HTTP failures and maps HTTP errors', async () => {
    let calls = 0;
    const retrying = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) return new Response('slow down', { status: 429 });
        return sseResponse([
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'back' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        ]);
      }) as unknown as typeof fetch,
    );
    const chunks = await collect(retrying, makeRequest());
    expect(chunks[0]).toEqual({ type: 'text', delta: 'back' });
    expect(calls).toBe(2);

    const httpError = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      vi.fn(
        async () => new Response('{"error":{"message":"nope"}}', { status: 400 }),
      ) as unknown as typeof fetch,
    );
    await expect(collect(httpError, makeRequest())).rejects.toThrow(/HTTP 400: nope/);
  });

  it('falls back to estimated usage when none arrives', async () => {
    const client = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      vi.fn(async () => sseResponse([])) as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    expect(chunks.at(-2)).toMatchObject({ type: 'usage', usage: { promptTokens: 7 } });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });
});

describe('request shaping and stream resilience', () => {
  it('sends a placeholder block for user messages with no content', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      sseResponse([
        { type: 'message_start', message: { usage: { input_tokens: 1 } } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      ]),
    );
    const client = new AnthropicClient(preset, { kind: 'api-key', apiKey: 'sk-ant-x' }, fetchMock);
    const request = makeRequest();
    request.messages = [{ role: 'user', content: '' }];
    await collect(client, request);
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)) as {
      messages: Array<{ content: Array<{ type: string; text?: string }> }>;
    };
    expect(body.messages[0]!.content[0]).toEqual({ type: 'text', text: '(empty message)' });
  });

  it('skips malformed stream payloads and keeps reading', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {not json\n\n'));
        controller.enqueue(
          encoder.encode('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n'),
        );
        controller.close();
      },
    });
    const fetchMock = vi.fn(async () => new Response(stream));
    const client = new AnthropicClient(preset, { kind: 'api-key', apiKey: 'sk-ant-x' }, fetchMock);
    const chunks = await collect(client, makeRequest());
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'end_turn' });
  });

  it('throws before fetching when the request signal is already aborted', async () => {
    const fetchMock = vi.fn(async () => sseResponse([]));
    const client = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      fetchMock as unknown as typeof fetch,
    );
    const controller = new AbortController();
    controller.abort();
    await expect(collect(client, { ...makeRequest(), signal: controller.signal })).rejects.toThrow(
      'Aborted',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends bearer auth for OAuth credentials', async () => {
    let seenHeaders: Headers | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      seenHeaders = new Headers(init?.headers);
      return sseResponse([
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
        { type: 'message_stop' },
      ]);
    });
    const client = new AnthropicClient(
      preset,
      { kind: 'oauth', accessToken: 'oauth-token-123' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    expect(chunks[0]).toEqual({ type: 'text', delta: 'hi' });
    expect(seenHeaders!.get('Authorization')).toBe('Bearer oauth-token-123');
    expect(seenHeaders!.get('x-api-key')).toBeNull();
  });

  it('overwrites usage on repeated message_start and message_delta frames', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        { type: 'message_start', message: { usage: { input_tokens: 12 } } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
        { type: 'message_delta', delta: {}, usage: { output_tokens: 5 } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } },
        { type: 'message_stop' },
      ]),
    );
    const client = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    const usage = chunks.find((chunk) => chunk.type === 'usage');
    expect(usage).toEqual({
      type: 'usage',
      usage: { promptTokens: 12, completionTokens: 9, totalTokens: 21 },
    });
  });

  it('reports the estimated prompt tokens as the fallback total', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
        { type: 'message_stop' },
      ]),
    );
    const client = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    const usage = chunks.find((chunk) => chunk.type === 'usage');
    expect(usage?.type).toBe('usage');
    if (usage?.type === 'usage') {
      expect(usage.usage.promptTokens).toBeGreaterThan(0);
      expect(usage.usage.completionTokens).toBe(0);
      expect(usage.usage.totalTokens).toBe(usage.usage.promptTokens);
    }
  });
});

describe('Anthropic stream index defaults', () => {
  it('completes a thinking block from a stop frame with no index', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { type: 'message_start', message: { usage: { input_tokens: 7 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'plan hard' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'sig-xyz' },
        },
        { type: 'content_block_stop' },
        { type: 'content_block_start', index: 1, content_block: { type: 'text' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ok' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ]),
    );
    const client = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: 'thinking_block',
        block: expect.objectContaining({ thinking: 'plan hard', signature: 'sig-xyz' }),
      }),
    );
    expect(chunks).toContainEqual({ type: 'text', delta: 'ok' });
  });
});
