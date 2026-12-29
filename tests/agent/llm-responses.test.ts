import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AnthropicClient,
  OpenAICompatibleClient,
  OpenAIResponsesClient,
  ZaiLLMClient,
} from '@/lib/agent/llm';
import { toResponsesInput } from '@/lib/agent/llm/openai-responses';
import type { LLMChunk, LLMRequest } from '@/lib/agent/types';
import { historyFromMessages, runAgentLoop } from '@/lib/agent/loop';
import type { ToolDefinition } from '@/lib/tools/types';
import type { ToolName } from '@/lib/types';
import { HarnessStore } from '@/lib/db';
import { createLLMClientFor } from '@/lib/providers/llm-factory';
import { requireProviderPreset } from '@/lib/providers/registry';
import { redactedSessionCopy } from '@/lib/session-response';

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

describe('OpenAIResponsesClient gating', () => {
  it('posts GPT-6 tool requests to /responses with store:false and flat tools', async () => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse(turnOneEvents());
    });
    const client = new OpenAIResponsesClient(
      openai,
      { kind: 'api-key', apiKey: 'sk-test' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    expect(capturedUrl).toBe('https://api.openai.com/v1/responses');
    expect(capturedBody.store).toBe(false);
    expect(capturedBody.include).toEqual(['reasoning.encrypted_content']);
    expect(capturedBody.instructions).toBe('system prompt');
    expect(capturedBody.tools).toEqual([
      { type: 'function', name: 'bash', description: 'run', parameters: { type: 'object' } },
    ]);
    expect(capturedBody.input).toEqual([{ type: 'message', role: 'user', content: 'hello' }]);

    expect(chunks.filter((chunk) => chunk.type === 'responses_output')).toEqual([
      { type: 'responses_output', item: REASONING_ITEM },
      { type: 'responses_output', item: FUNCTION_ITEM },
    ]);
    expect(chunks.filter((chunk) => chunk.type === 'text')).toEqual([
      { type: 'text', delta: 'working' },
    ]);
    expect(chunks.find((chunk) => chunk.type === 'tool_call')).toMatchObject({
      call: { id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' },
    });
    expect(chunks.at(-2)).toMatchObject({
      type: 'usage',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' });
  });

  it('delegates text-only GPT-6 requests to Chat Completions', async () => {
    let capturedUrl = '';
    const fetchMock = vi.fn(async (url: string) => {
      capturedUrl = url;
      return sseResponse([{ choices: [{ delta: { content: 'plain' } }] }]);
    });
    const client = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    const chunks = await collect(client, makeRequest('gpt-6.2-sol', false));
    expect(capturedUrl).toBe('https://api.openai.com/v1/chat/completions');
    expect(chunks[0]).toEqual({ type: 'text', delta: 'plain' });
  });

  it('uses Responses for other GPT-6 models with tools', async () => {
    let capturedUrl = '';
    const fetchMock = vi.fn(async (url: string) => {
      capturedUrl = url;
      return sseResponse(turnOneEvents());
    });
    const client = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    await collect(client, makeRequest('gpt-6.3-astra'));
    expect(capturedUrl).toBe('https://api.openai.com/v1/responses');
  });

  it('rejects interruption when the stream ends without response.completed', async () => {
    const fetchMock = vi.fn(async () => sseResponse(turnOneEvents(false)));
    const client = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    const chunks: LLMChunk[] = [];
    await expect(async () => {
      for await (const chunk of client.stream(makeRequest())) chunks.push(chunk);
    }).rejects.toThrow(/ended before response\.completed/);
    expect(chunks.some((chunk) => chunk.type === 'tool_call')).toBe(false);
    expect(chunks.some((chunk) => chunk.type === 'finish')).toBe(false);
  });

  it('estimates usage when response.completed omits usage', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        ...turnOneEvents(false),
        {
          type: 'response.completed',
          response: { status: 'completed', output: [REASONING_ITEM, FUNCTION_ITEM] },
        },
      ]),
    );
    const client = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    const chunks = await collect(client, makeRequest());
    const usage = chunks.find((chunk) => chunk.type === 'usage') as {
      usage: { promptTokens: number; completionTokens: number; totalTokens: number };
    };
    expect(usage.usage.promptTokens).toBeGreaterThan(0);
    expect(usage.usage.totalTokens).toBe(usage.usage.promptTokens + usage.usage.completionTokens);
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' });
  });

  it('emits output items as they arrive, dedupes completed repeats, and flushes calls in item order', async () => {
    const itemB = {
      ...FUNCTION_ITEM,
      id: 'fc_b',
      call_id: 'call_B',
      arguments: '{"command":"pwd"}',
    };
    const fetchMock = vi.fn(async () =>
      sseResponse([
        // Argument fragments for B arrive before anything is emitted.
        {
          type: 'response.function_call_arguments.delta',
          item_id: 'fc_b',
          delta: '{"command":"pwd"}',
        },
        { type: 'response.output_item.done', output_index: 0, item: FUNCTION_ITEM },
        { type: 'response.output_item.done', output_index: 1, item: itemB },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            output: [FUNCTION_ITEM, itemB],
          },
        },
      ]),
    );
    const client = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    const chunks = await collect(client, makeRequest());
    expect(chunks.filter((chunk) => chunk.type === 'responses_output')).toEqual([
      { type: 'responses_output', item: FUNCTION_ITEM },
      { type: 'responses_output', item: itemB },
    ]);
    expect(
      chunks
        .filter((chunk) => chunk.type === 'tool_call')
        .map((chunk) => (chunk as { call: { id: string } }).call.id),
    ).toEqual(['call_1', 'call_B']);
  });

  it('streams refusal deltas as visible text', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { type: 'response.refusal.delta', delta: 'I cannot' },
        { type: 'response.refusal.delta', delta: ' help with that' },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
          },
        },
      ]),
    );
    const client = new OpenAIResponsesClient(openai, { kind: 'none' }, fetchMock);
    const chunks = await collect(client, makeRequest());
    expect(chunks.filter((chunk) => chunk.type === 'text')).toEqual([
      { type: 'text', delta: 'I cannot' },
      { type: 'text', delta: ' help with that' },
    ]);
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('retries after buffered argument deltas but not after emitted refusal or replay chunks', async () => {
    let calls = 0;
    const retrying = new OpenAIResponsesClient(
      openai,
      { kind: 'none' },
      vi.fn(async () => {
        calls += 1;
        return calls === 1
          ? sseResponse([
              {
                type: 'response.function_call_arguments.delta',
                item_id: 'fc_1',
                delta: '{"command"',
              },
              { type: 'error', error: { message: 'rate limit boom' } },
            ])
          : sseResponse(turnOneEvents());
      }) as unknown as typeof fetch,
    );
    const chunks = await collect(retrying, makeRequest());
    expect(calls).toBe(2);
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' });

    for (const firstEvents of [
      [
        { type: 'response.refusal.delta', delta: 'no' },
        { type: 'error', error: { message: 'rate limit boom' } },
      ],
      [
        { type: 'response.output_item.done', output_index: 0, item: REASONING_ITEM },
        { type: 'error', error: { message: 'rate limit boom' } },
      ],
    ]) {
      let attempts = 0;
      const blocked = new OpenAIResponsesClient(
        openai,
        { kind: 'none' },
        vi.fn(async () => {
          attempts += 1;
          return sseResponse(firstEvents);
        }) as unknown as typeof fetch,
      );
      await expect(collect(blocked, makeRequest())).rejects.toThrow(/rate limit boom/);
      expect(attempts).toBe(1);
    }
  });

  it('fails on response.failed and incomplete events', async () => {
    const failed = new OpenAIResponsesClient(
      openai,
      { kind: 'none' },
      vi.fn(async () =>
        sseResponse([{ type: 'response.failed', response: { error: { message: 'boom failed' } } }]),
      ),
    );
    await expect(collect(failed, makeRequest())).rejects.toThrow(/boom failed/);
    const incomplete = new OpenAIResponsesClient(
      openai,
      { kind: 'none' },
      vi.fn(async () =>
        sseResponse([{ type: 'response.incomplete', response: { error: 'ran out' } }]),
      ),
    );
    await expect(collect(incomplete, makeRequest())).rejects.toThrow(/ran out/);
  });
});

describe('toResponsesInput', () => {
  it('maps images, constructed assistant items, replayed items, and tool outputs', () => {
    const items = toResponsesInput([
      { role: 'system', content: 'sys' },
      {
        role: 'user',
        content: 'look',
        images: [{ mediaType: 'image/png', data: 'aGk=' }],
      },
      { role: 'user', content: '', images: [{ mediaType: 'image/png', data: 'aGk=' }] },
      { role: 'user', content: 'plain' },
      {
        role: 'assistant',
        content: 'working',
        toolCalls: [{ id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' }],
      },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: 'ignored', responsesOutput: [REASONING_ITEM] },
      { role: 'tool', toolCallId: 'call_1', name: 'bash', content: 'file.txt' },
    ]);
    expect(items).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', image_url: 'data:image/png;base64,aGk=' },
          { type: 'input_text', text: 'look' },
        ],
      },
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: 'data:image/png;base64,aGk=' }],
      },
      { type: 'message', role: 'user', content: 'plain' },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'working' }],
      },
      { type: 'function_call', call_id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' },
      REASONING_ITEM,
      { type: 'function_call_output', call_id: 'call_1', output: 'file.txt' },
    ]);
  });

  it('types fallback message items for strict Responses proxies after a provider switch', () => {
    // History captured under another provider has no stored Responses
    // output items, so assistant turns reconstruct as typed messages.
    const items = toResponsesInput([
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: 'working',
        toolCalls: [{ id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' }],
      },
      { role: 'tool', toolCallId: 'call_1', name: 'bash', content: 'file.txt' },
    ]);
    expect(items).toEqual([
      { type: 'message', role: 'user', content: 'hi' },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'working' }],
      },
      { type: 'function_call', call_id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'file.txt' },
    ]);
  });
});

describe('factory selection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('selects Responses only for the openai preset', async () => {
    const store = new HarnessStore(':memory:');
    try {
      for (const id of ['openai', 'deepseek', 'zai', 'openrouter', 'custom']) {
        store.setProviderCredential(id, { kind: 'api-key', apiKey: 'sk-test' });
      }
      expect(await createLLMClientFor(store, 'openai')).toBeInstanceOf(OpenAIResponsesClient);
      const deepseek = await createLLMClientFor(store, 'deepseek');
      expect(deepseek).toBeInstanceOf(OpenAICompatibleClient);
      expect(deepseek).not.toBeInstanceOf(OpenAIResponsesClient);
      expect(await createLLMClientFor(store, 'zai')).toBeInstanceOf(ZaiLLMClient);
      expect(await createLLMClientFor(store, 'openrouter')).not.toBeInstanceOf(
        OpenAIResponsesClient,
      );
      expect(await createLLMClientFor(store, 'custom')).not.toBeInstanceOf(OpenAIResponsesClient);
    } finally {
      store.close();
    }
  });

  it('runs a default OpenAI tool-call-and-result flow through the factory client and loop', async () => {
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push({ url: String(url), body });
      if (bodies.length === 1) return sseResponse(turnOneEvents());
      return sseResponse([
        { type: 'response.output_text.delta', delta: 'done' },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
            output: [],
          },
        },
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-responses-loop-'));
    const store = new HarnessStore(':memory:');
    try {
      store.setProviderCredential('openai', { kind: 'api-key', apiKey: 'sk-test' });
      const llm = await createLLMClientFor(store, 'openai');
      const session = store.createSession({ providerId: 'openai', model: 'gpt-6.2-sol' });
      const events: unknown[] = [];
      const result = await runAgentLoop({
        sessionId: session.id,
        prompt: 'list the files',
        llm,
        store,
        providerId: 'openai',
        model: 'gpt-6.2-sol',
        permissionMode: 'auto',
        workspace,
        dataDir: path.join(workspace, '.data'),
        signal: new AbortController().signal,
        emit: (event) => events.push(event),
        requestApproval: async () => ({ decision: 'allow' }) as const,
        askUser: async () => 'an answer',
        summarizer: async () => 'summary',
        maxHistoryChars: 10_000_000,
      });
      expect(result.status).toBe('completed');
      expect(result.finalText).toBe('done');
      expect(bodies).toHaveLength(2);
      expect(bodies[0]!.url).toBe('https://api.openai.com/v1/responses');
      expect(bodies[0]!.body.store).toBe(false);
      const tools = bodies[0]!.body.tools as Array<Record<string, unknown>>;
      expect(tools).toContainEqual(expect.objectContaining({ type: 'function', name: 'bash' }));
      expect(tools.every((tool) => typeof tool.name === 'string' && !('function' in tool))).toBe(
        true,
      );

      // Second request replays reasoning then function_call verbatim, then
      // the function_call_output for the Responses call_id.
      expect(bodies[1]!.url).toBe('https://api.openai.com/v1/responses');
      const input = bodies[1]!.body.input as Array<Record<string, unknown>>;
      const reasoningIndex = input.findIndex((item) => item.type === 'reasoning');
      const callIndex = input.findIndex((item) => item.type === 'function_call');
      const outputIndex = input.findIndex((item) => item.type === 'function_call_output');
      expect(reasoningIndex).toBeGreaterThanOrEqual(0);
      expect(callIndex).toBeGreaterThan(reasoningIndex);
      expect(outputIndex).toBeGreaterThan(callIndex);
      expect(input[reasoningIndex]).toMatchObject(REASONING_ITEM);
      expect(input[callIndex]).toMatchObject({ call_id: 'call_1', name: 'bash' });
      expect(input[outputIndex]).toMatchObject({ call_id: 'call_1' });
      expect(typeof input[outputIndex]!.output).toBe('string');

      const stored = store.getSession(session.id)!;
      const persisted = stored.messages.find((message) => message.meta.responsesOutput);
      expect(persisted?.meta.responsesOutput).toEqual([REASONING_ITEM, FUNCTION_ITEM]);
      expect(JSON.stringify(events)).not.toContain('enc123');
      const clientCopy = redactedSessionCopy(stored, []);
      expect(JSON.stringify(clientCopy)).not.toContain('enc123');
      expect(clientCopy.messages.flatMap((m) => m.meta.responsesOutput ?? [])).toHaveLength(0);
    } finally {
      store.close();
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('heals an aborted parallel Responses turn on reload so no function_call is unanswered', async () => {
    const callA = {
      type: 'function_call',
      id: 'fc_a',
      call_id: 'call_A',
      name: 'aborter',
      arguments: '{}',
      status: 'completed',
    };
    const callB = { ...callA, id: 'fc_b', call_id: 'call_B' };
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { type: 'response.output_item.done', output_index: 0, item: REASONING_ITEM },
        { type: 'response.output_item.done', output_index: 1, item: callA },
        { type: 'response.output_item.done', output_index: 2, item: callB },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            output: [REASONING_ITEM, callA, callB],
          },
        },
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-responses-abort-'));
    const store = new HarnessStore(':memory:');
    try {
      store.setProviderCredential('openai', { kind: 'api-key', apiKey: 'sk-test' });
      const llm = await createLLMClientFor(store, 'openai');
      const session = store.createSession({ providerId: 'openai', model: 'gpt-6.2-sol' });
      const controller = new AbortController();
      const aborter: ToolDefinition = {
        name: 'aborter' as ToolName,
        label: 'Aborter',
        description: 'Aborts the run signal mid-turn.',
        risk: 'read',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          controller.abort();
          return { output: 'ran' };
        },
      };
      const result = await runAgentLoop({
        sessionId: session.id,
        prompt: 'run both calls',
        llm,
        store,
        providerId: 'openai',
        model: 'gpt-6.2-sol',
        permissionMode: 'auto',
        workspace,
        dataDir: path.join(workspace, '.data'),
        signal: controller.signal,
        emit: () => undefined,
        requestApproval: async () => ({ decision: 'allow' }) as const,
        askUser: async () => 'an answer',
        summarizer: async () => 'summary',
        maxHistoryChars: 10_000_000,
        dynamicTools: [aborter],
      });
      expect(result.status).toBe('aborted');
      const stored = store.getSession(session.id)!;
      const assistant = stored.messages.find((message) => message.meta.responsesOutput);
      expect(assistant?.toolCalls).toHaveLength(1);
      const functionItems = (assistant!.meta.responsesOutput ?? []).filter(
        (item) => item.type === 'function_call',
      );
      expect(functionItems.map((item) => item.call_id)).toEqual(['call_A', 'call_B']);

      const rebuilt = historyFromMessages(stored.messages, []);
      const input = toResponsesInput(rebuilt);
      const outputs = input.filter((item) => item.type === 'function_call_output');
      expect(outputs.map((item) => item.call_id)).toEqual(['call_A', '1_call_B_missing0']);
      expect(outputs[1]).toMatchObject({
        call_id: '1_call_B_missing0',
        output: 'Interrupted: this tool did not finish.',
      });
      const answered = new Set(outputs.map((item) => item.call_id));
      for (const item of input.filter((entry) => entry.type === 'function_call')) {
        expect(answered.has(item.call_id)).toBe(true);
      }

      // The same healed history stays paired under the other serializers,
      // so switching providers cannot orphan the synthesized output.
      const rebuiltAssistant = rebuilt.find(
        (message) => message.role === 'assistant' && message.toolCalls,
      );
      expect(rebuiltAssistant?.toolCalls?.map((call) => call.id)).toEqual([
        'call_A',
        '1_call_B_missing0',
      ]);

      let chatBody: Record<string, unknown> = {};
      const chatClient = new OpenAICompatibleClient(
        requireProviderPreset('deepseek'),
        { kind: 'none' },
        vi.fn(async (_url: string, init?: RequestInit) => {
          chatBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return sseResponse([{ choices: [{ delta: { content: 'ok' } }] }]);
        }) as unknown as typeof fetch,
      );
      for await (const _chunk of chatClient.stream({
        model: 'deepseek-flash',
        messages: rebuilt,
        tools: [],
        signal: new AbortController().signal,
      })) {
        // Drain the stub stream; assertions read the captured body.
      }
      const chatMessages = chatBody.messages as Array<Record<string, unknown>>;
      const chatAssistant = chatMessages.find((message) => message.role === 'assistant')!;
      const chatToolCalls = chatAssistant.tool_calls as Array<{ id: string }>;
      const chatToolIds = chatMessages
        .filter((message) => message.role === 'tool')
        .map((message) => message.tool_call_id);
      expect(chatToolCalls.map((call) => call.id)).toEqual(['call_A', '1_call_B_missing0']);
      expect(chatToolIds).toEqual(chatToolCalls.map((call) => call.id));

      let anthropicBody: Record<string, unknown> = {};
      const anthropicClient = new AnthropicClient(
        requireProviderPreset('anthropic'),
        { kind: 'none' },
        vi.fn(async (_url: string, init?: RequestInit) => {
          anthropicBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return sseResponse([{ type: 'message_start', message: { usage: { input_tokens: 1 } } }]);
        }) as unknown as typeof fetch,
      );
      for await (const _chunk of anthropicClient.stream({
        model: 'claude-sonnet-5-6',
        messages: rebuilt,
        tools: [],
        signal: new AbortController().signal,
      })) {
        // Drain the stub stream; assertions read the captured body.
      }
      const anthropicMessages = anthropicBody.messages as Array<{
        role: string;
        content: Array<Record<string, unknown>>;
      }>;
      const allBlocks = anthropicMessages.flatMap((message) => message.content);
      const toolUseIds = allBlocks
        .filter((block) => block.type === 'tool_use')
        .map((block) => block.id);
      const toolResultIds = allBlocks
        .filter((block) => block.type === 'tool_result')
        .map((block) => block.tool_use_id);
      expect(toolUseIds).toEqual(['call_A', '1_call_B_missing0']);
      expect(toolResultIds).toEqual(toolUseIds);
    } finally {
      store.close();
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('OpenAIResponsesClient duplicate and unknown events', () => {
  it('suppresses a repeated output item and ignores unknown event types', async () => {
    const events = turnOneEvents();
    const duplicated = [
      events[0],
      { type: 'response.queued' },
      ...events.slice(1, events.length - 1),
      // Repeat of the reasoning item done frame: same dedupe key.
      events[0],
      events[events.length - 1],
    ];
    const fetchMock = vi.fn(async () => sseResponse(duplicated));
    const client = new OpenAIResponsesClient(
      openai,
      { kind: 'api-key', apiKey: 'sk-test' },
      fetchMock as unknown as typeof fetch,
    );
    const chunks = await collect(client, makeRequest());
    const outputs = chunks.filter((chunk) => chunk.type === 'responses_output');
    expect(outputs).toHaveLength(2);
    expect(chunks.filter((chunk) => chunk.type === 'text')).toEqual([
      { type: 'text', delta: 'working' },
    ]);
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' });
  });
});
