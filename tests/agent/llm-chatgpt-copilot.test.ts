import { describe, expect, it, vi } from 'vitest';
import { HarnessStore } from '@/lib/db';
import { AnthropicClient, OpenAICompatibleClient, OpenAIResponsesClient } from '@/lib/agent/llm';
import type { LLMChunk, LLMRequest } from '@/lib/agent/types';
import { createLLMClientFor } from '@/lib/providers/llm-factory';
import { requireProviderPreset } from '@/lib/providers/registry';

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

function chatEvents(): unknown[] {
  return [
    { type: 'response.output_text.delta', delta: 'hi' },
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        output: [],
      },
    },
  ];
}

function compatEvents(): unknown[] {
  return [
    { choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ];
}

const BASH_TOOL = {
  type: 'function' as const,
  function: { name: 'bash', description: 'run', parameters: { type: 'object' } },
};

function makeRequest(tools: LLMRequest['tools'] = [BASH_TOOL]): LLMRequest {
  return {
    model: 'gpt-6.2-sol',
    messages: [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'hello' },
    ],
    tools,
    signal: new AbortController().signal,
  };
}

async function collect(
  client: { stream: (r: LLMRequest) => AsyncGenerator<LLMChunk> },
  req: LLMRequest,
): Promise<LLMChunk[]> {
  const chunks: LLMChunk[] = [];
  for await (const chunk of client.stream(req)) chunks.push(chunk);
  return chunks;
}

describe('llm-factory selection for new presets', () => {
  it('selects Responses for chatgpt and copilot, compatible for locals, anthropic for zenmux-anthropic', async () => {
    const store = new HarnessStore(':memory:');
    try {
      store.setProviderCredential('chatgpt', {
        kind: 'oauth',
        accessToken: 'chatgpt-access-123456',
        accountId: 'acct-1',
      });
      store.setProviderCredential('github-copilot', {
        kind: 'oauth',
        accessToken: 'copilot-token-123456',
        refreshToken: 'gh-token-123',
      });
      store.setProviderCredential('zenmux-anthropic', {
        kind: 'api-key',
        apiKey: 'zenmux-key-123456',
      });
      expect(await createLLMClientFor(store, 'chatgpt')).toBeInstanceOf(OpenAIResponsesClient);
      expect(await createLLMClientFor(store, 'github-copilot')).toBeInstanceOf(
        OpenAIResponsesClient,
      );
      expect(await createLLMClientFor(store, 'zenmux-anthropic')).toBeInstanceOf(AnthropicClient);
      expect(await createLLMClientFor(store, 'lmstudio')).toBeInstanceOf(OpenAICompatibleClient);
      expect(await createLLMClientFor(store, 'llamacpp')).toBeInstanceOf(OpenAICompatibleClient);
    } finally {
      store.close();
    }
  });
});

describe('ChatGPT Responses requests', () => {
  const preset = requireProviderPreset('chatgpt');

  it('posts text-only requests to /responses with account and beta headers', async () => {
    let capturedUrl = '';
    let capturedHeaders = new Headers();
    let capturedBody: Record<string, unknown> = {};
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedHeaders = new Headers(init?.headers);
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse(chatEvents());
    });
    const client = new OpenAIResponsesClient(
      preset,
      { kind: 'oauth', accessToken: 'chatgpt-access-123456', accountId: 'acct-9' },
      fetchMock as unknown as typeof fetch,
    );
    await collect(client, makeRequest([]));
    expect(capturedUrl).toBe('https://chatgpt.com/backend-api/codex/responses');
    expect(capturedHeaders.get('chatgpt-account-id')).toBe('acct-9');
    expect(capturedHeaders.get('openai-beta')).toBe('responses=experimental');
    expect(capturedHeaders.get('originator')).toBe('codex_cli_rs');
    expect(capturedHeaders.get('authorization')).toBe('Bearer chatgpt-access-123456');
    expect(capturedBody.store).toBe(false);
    expect(capturedBody.include).toEqual(['reasoning.encrypted_content']);
    expect(capturedBody).not.toHaveProperty('max_output_tokens');
  });

  it('omits the account header when the credential has no account id', async () => {
    let capturedHeaders = new Headers();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedHeaders = new Headers(init?.headers);
      return sseResponse(chatEvents());
    });
    const client = new OpenAIResponsesClient(
      preset,
      { kind: 'oauth', accessToken: 'chatgpt-access-123456' },
      fetchMock as unknown as typeof fetch,
    );
    await collect(client, makeRequest([]));
    expect(capturedHeaders.get('chatgpt-account-id')).toBeNull();
  });
});

describe('new preset wire behavior', () => {
  it('posts Copilot requests to /responses with editor headers and no ChatGPT extras', async () => {
    const preset = requireProviderPreset('github-copilot');
    let capturedUrl = '';
    let capturedHeaders = new Headers();
    let capturedBody: Record<string, unknown> = {};
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedHeaders = new Headers(init?.headers);
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse([
        {
          type: 'response.function_call_arguments.delta',
          item_id: 'fc_1',
          output_index: 0,
          delta: '{"command":"ls"}',
        },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_copilot_1',
            name: 'bash',
            arguments: '{"command":"ls"}',
          },
        },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            output: [],
          },
        },
      ]);
    });
    const client = new OpenAIResponsesClient(
      preset,
      { kind: 'oauth', accessToken: 'copilot-token-123456', refreshToken: 'gh-token-123' },
      fetchMock as unknown as typeof fetch,
    );
    const request = makeRequest([BASH_TOOL]);
    request.model = preset.defaultModel;
    const chunks = await collect(client, request);
    expect(chunks).toContainEqual({
      type: 'tool_call',
      call: { id: 'call_copilot_1', name: 'bash', arguments: '{"command":"ls"}' },
    });
    expect((capturedBody.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual([
      'bash',
    ]);
    expect(capturedUrl).toBe('https://api.githubcopilot.com/responses');
    expect(capturedBody.store).toBe(false);
    expect(capturedHeaders.get('chatgpt-account-id')).toBeNull();
    expect(capturedHeaders.get('openai-beta')).toBeNull();
    expect(capturedHeaders.get('originator')).toBeNull();
    expect(capturedHeaders.get('copilot-integration-id')).toBe('vscode-chat');
    expect(capturedHeaders.get('editor-version')).toBe('vscode/1.95.0');
    expect(capturedHeaders.get('editor-plugin-version')).toBe('copilot-chat/0.22.0');
    expect(capturedHeaders.get('user-agent')).toBe('GitHubCopilotChat/0.22.0');
    expect(capturedHeaders.get('openai-intent')).toBe('conversation-panel');
    expect(capturedHeaders.get('authorization')).toBe('Bearer copilot-token-123456');
  });

  it('posts ZenMux Anthropic-protocol requests to /v1/messages with x-api-key', async () => {
    const preset = requireProviderPreset('zenmux-anthropic');
    let capturedUrl = '';
    let capturedHeaders = new Headers();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedHeaders = new Headers(init?.headers);
      return sseResponse([
        { type: 'message_start', message: { usage: { input_tokens: 3 } } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      ]);
    });
    const client = new AnthropicClient(
      preset,
      { kind: 'api-key', apiKey: 'zenmux-key-123456' },
      fetchMock as unknown as typeof fetch,
    );
    await collect(client, makeRequest());
    expect(capturedUrl).toBe('https://zenmux.ai/api/anthropic/v1/messages');
    expect(capturedHeaders.get('x-api-key')).toBe('zenmux-key-123456');
    expect(capturedHeaders.get('authorization')).toBeNull();
    expect(capturedHeaders.get('anthropic-version')).toBe('2023-06-01');
  });

  it('posts LM Studio requests locally without an Authorization header', async () => {
    const preset = requireProviderPreset('lmstudio');
    let capturedUrl = '';
    let capturedHeaders = new Headers();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedHeaders = new Headers(init?.headers);
      return sseResponse(compatEvents());
    });
    const client = new OpenAICompatibleClient(
      preset,
      { kind: 'none' },
      fetchMock as unknown as typeof fetch,
    );
    const request = makeRequest();
    request.model = preset.defaultModel;
    await collect(client, request);
    expect(capturedUrl).toBe('http://127.0.0.1:1234/v1/chat/completions');
    expect(capturedHeaders.get('authorization')).toBeNull();
  });
});
