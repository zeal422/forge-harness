import { randomUUID } from 'node:crypto';
import type { AgentMessage, LLMChunk, LLMClient, LLMRequest } from '../types';
import type { ProviderPreset } from '../../providers/types';
import {
  abortableSignal,
  abortableSleep,
  estimatePromptTokens,
  isRetryable,
  type ProviderAuth,
  readErrorMessage,
  ssePayloads,
  type ToolAccumulator,
} from './shared';

interface AnthropicStreamEvent {
  type?: string;
  index?: number;
  error?: { message?: string };
  content_block?: { type?: string; id?: string; name?: string };
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
  message?: { usage?: { input_tokens?: number; output_tokens?: number } };
  usage?: { input_tokens?: number; output_tokens?: number };
}

function safeParseJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string };

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicBlock[];
}

function toAnthropicMessages(messages: AgentMessage[]): AnthropicMessage[] {
  const converted: AnthropicMessage[] = [];
  const pushBlock = (role: 'user' | 'assistant', blocks: AnthropicBlock[]): void => {
    const last = converted.at(-1);
    if (last && last.role === role) {
      last.content.push(...blocks);
      return;
    }
    converted.push({ role, content: blocks });
  };

  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'user') {
      const blocks: AnthropicBlock[] = (message.images ?? []).map((image) => ({
        type: 'image' as const,
        source: { type: 'base64' as const, media_type: image.mediaType, data: image.data },
      }));
      if (message.content) blocks.push({ type: 'text', text: message.content });
      if (blocks.length === 0) blocks.push({ type: 'text', text: '(empty message)' });
      pushBlock('user', blocks);
      continue;
    }
    if (message.role === 'tool') {
      pushBlock('user', [
        { type: 'tool_result', tool_use_id: message.toolCallId ?? '', content: message.content },
      ]);
      continue;
    }
    const blocks: AnthropicBlock[] = [];
    if (message.content) blocks.push({ type: 'text', text: message.content });
    for (const call of message.toolCalls ?? []) {
      blocks.push({
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: safeParseJson(call.arguments),
      });
    }
    if (blocks.length > 0) pushBlock('assistant', blocks);
  }
  return converted;
}

/** Streaming client for the Anthropic Messages API (api-key or OAuth bearer auth). */
export class AnthropicClient implements LLMClient {
  constructor(
    private preset: ProviderPreset,
    private auth: ProviderAuth,
    private fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch,
  ) {}

  private authHeaders(): Record<string, string> {
    if (this.auth.kind === 'oauth') {
      return { Authorization: `Bearer ${this.auth.accessToken}` };
    }
    if (this.auth.kind === 'api-key') {
      return { 'x-api-key': this.auth.apiKey };
    }
    return {};
  }

  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk, void, unknown> {
    let attempt = 0;
    let yielded = false;
    const maxAttempts = 3;

    while (attempt < maxAttempts) {
      attempt += 1;
      const { controller, cleanup } = abortableSignal(request.signal);
      try {
        const system = request.messages
          .filter((message) => message.role === 'system')
          .map((message) => message.content)
          .join('\n');
        const body = {
          model: request.model,
          max_tokens: 8192,
          stream: true,
          ...(system ? { system } : {}),
          messages: toAnthropicMessages(request.messages),
          tools: request.tools.map((tool) => ({
            name: tool.function.name,
            description: tool.function.description,
            input_schema: tool.function.parameters,
          })),
          tool_choice: { type: 'auto' },
        };

        // Never dispatch an already-aborted request, whatever fetch does
        // with the signal it is handed.
        if (request.signal.aborted) throw new Error('Aborted');
        const response = await this.fetchImpl(`${this.preset.baseUrl}/v1/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'anthropic-version': '2023-06-01',
            'User-Agent': 'forge-harness',
            ...this.authHeaders(),
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!response.ok) {
          const detail = await readErrorMessage(response);
          throw new Error(`HTTP ${response.status}: ${detail}`);
        }

        const toolCalls = new Map<number, ToolAccumulator>();
        let inputTokens = 0;
        let outputTokens = 0;
        let stopReason: string | null = null;

        for await (const payload of ssePayloads(response, request.signal)) {
          if (request.signal.aborted) throw new Error('Aborted');
          let event: AnthropicStreamEvent;
          try {
            event = JSON.parse(payload) as AnthropicStreamEvent;
          } catch {
            continue;
          }
          if (event.type === 'error') {
            throw new Error(event.error?.message ?? 'Anthropic stream error.');
          }
          if (event.type === 'message_start' && event.message?.usage?.input_tokens !== undefined) {
            // Usage frames carry totals, so repeated frames overwrite
            // instead of accumulating (a gateway may emit intermediates).
            inputTokens = event.message.usage.input_tokens;
          }
          if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
            toolCalls.set(event.index ?? 0, {
              id: event.content_block.id,
              name: event.content_block.name,
              arguments: '',
            });
          }
          if (event.type === 'content_block_delta') {
            if (event.delta?.type === 'text_delta' && event.delta.text) {
              yielded = true;
              yield { type: 'text', delta: event.delta.text };
            }
            if (event.delta?.type === 'input_json_delta' && event.delta.partial_json) {
              const accumulator = toolCalls.get(event.index ?? 0);
              if (accumulator) accumulator.arguments += event.delta.partial_json;
            }
          }
          if (event.type === 'message_delta') {
            if (event.usage?.output_tokens !== undefined) {
              outputTokens = event.usage.output_tokens;
            }
            if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
          }
        }

        for (const accumulator of toolCalls.values()) {
          yield {
            type: 'tool_call',
            call: {
              id: accumulator.id || `call_${randomUUID()}`,
              name: (accumulator.name ?? 'unknown') as never,
              arguments: accumulator.arguments || '{}',
            },
          };
        }
        yield {
          type: 'usage',
          usage:
            inputTokens || outputTokens
              ? {
                  promptTokens: inputTokens,
                  completionTokens: outputTokens,
                  totalTokens: inputTokens + outputTokens,
                }
              : {
                  promptTokens: estimatePromptTokens(request.messages),
                  completionTokens: 0,
                  totalTokens: estimatePromptTokens(request.messages),
                },
        };
        const reason =
          stopReason === 'tool_use'
            ? 'tool_calls'
            : stopReason === 'max_tokens'
              ? 'length'
              : (stopReason ?? 'stop');
        yield { type: 'finish', reason };
        return;
      } catch (error) {
        // Release the in-flight socket so a retry does not accumulate
        // half-read SSE connections.
        try {
          controller.abort();
        } catch {
          // Already aborted.
        }
        if (request.signal.aborted) throw new Error('Aborted');
        const message = error instanceof Error ? error.message : String(error);
        if (!isRetryable(message) || attempt >= maxAttempts || yielded) {
          throw new Error(`LLM request failed: ${message}`);
        }
        await abortableSleep(400 * 2 ** (attempt - 1), request.signal);
      } finally {
        cleanup();
      }
    }
  }
}
