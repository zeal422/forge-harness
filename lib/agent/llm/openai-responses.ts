import { randomUUID } from 'node:crypto';
import type { AgentMessage, LLMChunk, LLMRequest } from '../types';
import type { ProviderPreset } from '../../providers/types';
import type { ResponsesOutputItemRecord } from '../../types';
import { OpenAICompatibleClient } from './openai-compatible';
import {
  abortableSignal,
  abortableSleep,
  estimatePromptTokens,
  isRetryable,
  providerRequestHeaders,
  readErrorMessage,
  ssePayloads,
  type ProviderAuth,
} from './shared';

/** GPT-6.x ids whose tool calling OpenAI serves only on the Responses API. */
export const GPT6_RESPONSES_MODELS = new Set([
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6.1-terra',
  'gpt-6-luna',
]);

interface ResponsesEvent {
  type?: string;
  item_id?: string;
  output_index?: number;
  delta?: string;
  arguments?: string;
  item?: ResponsesOutputItemRecord;
  response?: {
    output?: ResponsesOutputItemRecord[] | null;
    usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
    error?: { message?: string } | string | null;
  };
  error?: { message?: string } | string | null;
  message?: string;
}

interface CallAccumulator {
  id?: string;
  name?: string;
  arguments: string;
}

function callAccumulator(calls: Map<string, CallAccumulator>, key: string): CallAccumulator {
  const existing = calls.get(key);
  if (existing) return existing;
  const created: CallAccumulator = { arguments: '' };
  calls.set(key, created);
  return created;
}

function registerFunctionCall(
  calls: Map<string, CallAccumulator>,
  item: ResponsesOutputItemRecord,
  outputIndex: number | undefined,
): string {
  const key =
    typeof item.id === 'string'
      ? item.id
      : typeof item.call_id === 'string'
        ? item.call_id
        : `idx:${outputIndex ?? 0}`;
  const accumulator = callAccumulator(calls, key);
  if (typeof item.call_id === 'string' && item.call_id) accumulator.id = item.call_id;
  if (typeof item.name === 'string' && !accumulator.name) accumulator.name = item.name;
  if (typeof item.arguments === 'string' && item.arguments) {
    accumulator.arguments = item.arguments;
  }
  return key;
}

function responsesItemKey(item: ResponsesOutputItemRecord): string {
  return typeof item.id === 'string' ? `id:${item.id}` : `json:${JSON.stringify(item)}`;
}

function responsesErrorMessage(event: ResponsesEvent): string {
  const error = event.response?.error ?? event.error;
  if (typeof error === 'string') return error;
  if (error?.message) return error.message;
  return event.message || 'The model endpoint returned an error.';
}

/**
 * Maps replayed history to Responses input items. Stored raw output items
 * (reasoning/function_call/message) replay verbatim and in order; turns
 * without them reconstruct assistant message and function_call items.
 */
export function toResponsesInput(messages: AgentMessage[]): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'user') {
      const images = message.images ?? [];
      if (images.length === 0) {
        items.push({ type: 'message', role: 'user', content: message.content });
        continue;
      }
      items.push({
        type: 'message',
        role: 'user',
        content: [
          ...images.map((image) => ({
            type: 'input_image',
            image_url: `data:${image.mediaType};base64,${image.data}`,
          })),
          ...(message.content ? [{ type: 'input_text', text: message.content }] : []),
        ],
      });
      continue;
    }
    if (message.role === 'tool') {
      items.push({
        type: 'function_call_output',
        call_id: message.toolCallId,
        output: message.content,
      });
      continue;
    }
    if (message.responsesOutput && message.responsesOutput.length > 0) {
      // Defense in depth for direct callers: only replayable item shapes
      // transmit. Stored rows already went through rebuild sanitization;
      // valid reasoning/message/function_call items pass through unchanged
      // except malformed function_call fields, which normalize here.
      for (const item of message.responsesOutput) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        if (item.type === 'reasoning' || item.type === 'message') {
          items.push(item);
        } else if (item.type === 'function_call') {
          items.push({
            ...item,
            call_id: typeof item.call_id === 'string' ? item.call_id : 'call',
            name: typeof item.name === 'string' ? item.name : 'unknown',
            arguments: typeof item.arguments === 'string' ? item.arguments : '{}',
          });
        }
      }
      continue;
    }
    if (message.content) {
      items.push({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: message.content }],
      });
    }
    for (const call of message.toolCalls ?? []) {
      items.push({
        type: 'function_call',
        call_id: call.id,
        name: call.name,
        arguments: call.arguments,
      });
    }
  }
  return items;
}

/**
 * Responses API client for OpenAI GPT-6.x tool requests. Text-only requests
 * delegate to the Chat Completions stream; tool requests post to /responses
 * with `store: false` and capture completed output items (reasoning items
 * included) for verbatim replay on the next request.
 */
export class OpenAIResponsesClient extends OpenAICompatibleClient {
  constructor(
    preset: ProviderPreset,
    auth: ProviderAuth,
    fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch,
  ) {
    super(preset, auth, fetchImpl);
  }

  private isResponsesRequest(request: LLMRequest): boolean {
    // Kind 'responses' presets (ChatGPT subscription) serve every request
    // on Responses; the OpenAI preset uses it only for GPT-6.x tool calls.
    if (this.preset.kind === 'responses') return true;
    return (
      this.preset.id === 'openai' &&
      GPT6_RESPONSES_MODELS.has(request.model) &&
      request.tools.length > 0
    );
  }

  override async *stream(request: LLMRequest): AsyncGenerator<LLMChunk, void, unknown> {
    if (!this.isResponsesRequest(request)) {
      yield* super.stream(request);
      return;
    }
    let attempt = 0;
    let yielded = false;
    const maxAttempts = 3;
    const instructions = request.messages
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n');

    while (attempt < maxAttempts) {
      attempt += 1;
      const { controller, cleanup } = abortableSignal(request.signal);
      try {
        const headers = providerRequestHeaders(this.preset, this.auth);
        if (this.preset.id === 'chatgpt') {
          headers['openai-beta'] = 'responses=experimental';
          headers.originator = 'codex_cli_rs';
          if (this.auth.kind === 'oauth' && this.auth.accountId) {
            headers['chatgpt-account-id'] = this.auth.accountId;
          }
        }

        const body: Record<string, unknown> = {
          model: request.model,
          stream: true,
          store: false,
          include: ['reasoning.encrypted_content'],
          ...(instructions ? { instructions } : {}),
          input: toResponsesInput(request.messages),
          tools: request.tools.map((tool) => ({
            type: 'function',
            name: tool.function.name,
            description: tool.function.description,
            parameters: tool.function.parameters,
          })),
        };

        if (request.signal.aborted) throw new Error('Aborted');
        const response = await this.fetchImpl(`${this.preset.baseUrl}/responses`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!response.ok) {
          const detail = await readErrorMessage(response);
          throw new Error(`HTTP ${response.status}: ${detail}`);
        }

        const calls = new Map<string, CallAccumulator>();
        const emittedEntries: Array<{ item: ResponsesOutputItemRecord; callKey: string | null }> =
          [];
        const yieldedKeys = new Set<string>();
        let sawCompleted = false;
        let textChars = 0;
        let usage: {
          promptTokens: number;
          completionTokens: number;
          totalTokens: number;
        } | null = null;

        for await (const payload of ssePayloads(response, request.signal)) {
          if (request.signal.aborted) throw new Error('Aborted');
          let event: ResponsesEvent;
          try {
            event = JSON.parse(payload) as ResponsesEvent;
          } catch {
            continue;
          }
          if (
            (event.type === 'response.output_text.delta' ||
              event.type === 'response.refusal.delta') &&
            event.delta
          ) {
            yielded = true;
            textChars += event.delta.length;
            yield { type: 'text', delta: event.delta };
          } else if (event.type === 'response.function_call_arguments.delta' && event.delta) {
            // Buffered only: nothing has left the generator, so a retry
            // cannot duplicate output downstream.
            const key = event.item_id ?? `idx:${event.output_index ?? 0}`;
            callAccumulator(calls, key).arguments += event.delta;
          } else if (event.type === 'response.function_call_arguments.done') {
            const key = event.item_id ?? `idx:${event.output_index ?? 0}`;
            const accumulator = callAccumulator(calls, key);
            if (event.arguments) accumulator.arguments = event.arguments;
          } else if (event.type === 'response.output_item.done' && event.item) {
            const callKey =
              event.item.type === 'function_call'
                ? registerFunctionCall(calls, event.item, event.output_index)
                : null;
            const dedupeKey = responsesItemKey(event.item);
            if (!yieldedKeys.has(dedupeKey)) {
              yieldedKeys.add(dedupeKey);
              emittedEntries.push({ item: event.item, callKey });
              yielded = true;
              yield { type: 'responses_output', item: event.item };
            }
          } else if (event.type === 'response.completed') {
            sawCompleted = true;
            if (event.response?.output) {
              for (const item of event.response.output) {
                const callKey =
                  item.type === 'function_call'
                    ? registerFunctionCall(calls, item, undefined)
                    : null;
                const dedupeKey = responsesItemKey(item);
                if (!yieldedKeys.has(dedupeKey)) {
                  yieldedKeys.add(dedupeKey);
                  emittedEntries.push({ item, callKey });
                  yielded = true;
                  yield { type: 'responses_output', item };
                }
              }
            }
            if (event.response?.usage) {
              usage = {
                promptTokens: event.response.usage.input_tokens ?? 0,
                completionTokens: event.response.usage.output_tokens ?? 0,
                totalTokens: event.response.usage.total_tokens ?? 0,
              };
            }
          } else if (
            event.type === 'response.failed' ||
            event.type === 'response.incomplete' ||
            event.type === 'error'
          ) {
            throw new Error(responsesErrorMessage(event));
          }
        }

        if (!sawCompleted) {
          throw new Error('Responses stream ended before response.completed');
        }
        let argChars = 0;
        const flushed = new Set<string>();
        const flushCall = function* (key: string): Generator<LLMChunk> {
          if (flushed.has(key)) return;
          flushed.add(key);
          const call = calls.get(key)!;
          argChars += call.arguments.length;
          yield {
            type: 'tool_call',
            call: {
              id: call.id || `call_${randomUUID()}`,
              name: (call.name ?? 'unknown') as never,
              arguments: call.arguments || '{}',
            },
          };
        };
        // Tool calls flush in emitted item order so persisted row order
        // matches responsesOutput order; delta-only accumulators follow.
        for (const entry of emittedEntries) {
          if (entry.callKey !== null) yield* flushCall(entry.callKey);
        }
        for (const key of calls.keys()) {
          yield* flushCall(key);
        }
        if (!usage) {
          const promptTokens = estimatePromptTokens(request.messages);
          const completionTokens = Math.ceil((textChars + argChars) / 4);
          usage = {
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens,
          };
        }
        yield { type: 'usage', usage };
        yield { type: 'finish', reason: calls.size > 0 ? 'tool_calls' : 'stop' };
        return;
      } catch (error) {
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
