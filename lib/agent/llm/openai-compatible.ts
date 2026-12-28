import { randomUUID } from 'node:crypto';
import type { AgentMessage, LLMChunk, LLMClient, LLMRequest } from '../types';
import type { ProviderPreset } from '../../providers/types';
import {
  abortableSignal,
  abortableSleep,
  type ChatChunk,
  estimatePromptTokens,
  isRetryable,
  type ProviderAuth,
  readErrorMessage,
  ssePayloads,
  toProviderMessages,
  ToolCallAccumulators,
} from './shared';

/** Streaming client for every OpenAI-compatible endpoint (DeepSeek, OpenRouter, Groq, Ollama, ...). */
export class OpenAICompatibleClient implements LLMClient {
  constructor(
    protected preset: ProviderPreset,
    protected auth: ProviderAuth,
    protected fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch,
  ) {}

  /** Request body for one attempt; subclasses add endpoint-specific fields. */
  protected buildBody(
    request: LLMRequest,
    messages: AgentMessage[],
    includeUsage: boolean,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: toProviderMessages(messages, {
        echoReasoningContent: this.preset.echoReasoningContent === true,
      }),
      tools: request.tools,
      stream: true,
    };
    if (includeUsage) body.stream_options = { include_usage: true };
    return body;
  }

  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk, void, unknown> {
    let attempt = 0;
    let yielded = false;
    const maxAttempts = 3;
    // Some OpenAI-compatible gateways reject `stream_options`; fall back to a
    // plain request when the error says so.
    let includeUsage = true;

    while (attempt < maxAttempts) {
      attempt += 1;
      const { controller, cleanup } = abortableSignal(request.signal);
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'User-Agent': 'forge-harness',
        };
        if (this.auth.kind === 'api-key') headers.Authorization = `Bearer ${this.auth.apiKey}`;
        if (this.auth.kind === 'oauth') headers.Authorization = `Bearer ${this.auth.accessToken}`;

        const body = this.buildBody(request, request.messages, includeUsage);

        // Never dispatch an already-aborted request, whatever fetch does
        // with the signal it is handed.
        if (request.signal.aborted) throw new Error('Aborted');
        const response = await this.fetchImpl(`${this.preset.baseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!response.ok) {
          const detail = await readErrorMessage(response);
          if (includeUsage && response.status === 400 && /stream_options/i.test(detail)) {
            includeUsage = false;
            attempt -= 1;
            continue;
          }
          throw new Error(`HTTP ${response.status}: ${detail}`);
        }

        const toolCalls = new ToolCallAccumulators();
        let finishReason: string | null = null;
        let textChars = 0;
        let usage: {
          promptTokens: number;
          completionTokens: number;
          totalTokens: number;
        } | null = null;

        for await (const payload of ssePayloads(response, request.signal)) {
          if (request.signal.aborted) throw new Error('Aborted');
          let chunk: ChatChunk;
          try {
            chunk = JSON.parse(payload) as ChatChunk;
          } catch {
            continue;
          }
          if (chunk.error) {
            const message = typeof chunk.error === 'string' ? chunk.error : chunk.error.message;
            throw new Error(message || 'The model endpoint returned an error.');
          }
          const choice = chunk.choices?.[0];
          if (choice?.delta?.reasoning_content) {
            yielded = true;
            yield { type: 'reasoning', delta: choice.delta.reasoning_content };
          }
          if (choice?.delta?.content) {
            yielded = true;
            textChars += choice.delta.content.length;
            yield { type: 'text', delta: choice.delta.content };
          }
          for (const call of choice?.delta?.tool_calls ?? []) {
            toolCalls.add(call);
          }
          if (chunk.usage) {
            usage = {
              promptTokens: chunk.usage.prompt_tokens ?? 0,
              completionTokens: chunk.usage.completion_tokens ?? 0,
              totalTokens: chunk.usage.total_tokens ?? 0,
            };
          }
          if (choice?.finish_reason) finishReason = choice.finish_reason;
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
          usage: usage ?? {
            // Providers that never send a usage frame: estimate both sides
            // so cost and token stats stay roughly honest.
            promptTokens: estimatePromptTokens(request.messages),
            completionTokens: Math.ceil((textChars + toolCalls.totalArgumentChars) / 4),
            totalTokens:
              estimatePromptTokens(request.messages) +
              Math.ceil((textChars + toolCalls.totalArgumentChars) / 4),
          },
        };
        yield { type: 'finish', reason: finishReason ?? 'stop' };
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
