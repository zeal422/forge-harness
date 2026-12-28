import { createHash, randomUUID } from 'node:crypto';
import type { AgentMessage, LLMChunk, LLMClient, LLMRequest } from '../types';
import type { ProviderPreset } from '../../providers/types';
import type { ThinkingBlockRecord } from '../../types';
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
  content_block?: {
    type?: string;
    id?: string;
    name?: string;
    thinking?: string;
    signature?: string;
    data?: string;
  };
  delta?: {
    type?: string;
    text?: string;
    partial_json?: string;
    stop_reason?: string;
    thinking?: string;
    signature?: string;
  };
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
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string };

function toAnthropicThinkingBlock(block: ThinkingBlockRecord): AnthropicBlock {
  // Internal replay fields (positions, prefix hash) never serialize.
  return block.type === 'thinking'
    ? { type: 'thinking', thinking: block.thinking, signature: block.signature }
    : { type: 'redacted_thinking', data: block.data };
}

interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

interface AnthropicPrefixSource {
  model: string;
  system: string;
  tools: AnthropicTool[];
}

/**
 * Hash of the exact request prefix a response was produced from. Model,
 * system text, tools, and the converted messages preceding a turn are all
 * part of it: signed thinking blocks are bound to that conversation prefix
 * and replay under a changed one is rejected.
 */
function anthropicPrefixHash(source: AnthropicPrefixSource, messages: AnthropicMessage[]): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        model: source.model,
        system: source.system,
        tools: source.tools,
        messages,
      }),
    )
    .digest('hex');
}

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicBlock[];
}

function toAnthropicMessages(
  messages: AgentMessage[],
  source: AnthropicPrefixSource,
): AnthropicMessage[] {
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
    const core: AnthropicBlock[] = [];
    if (message.content) core.push({ type: 'text', text: message.content });
    for (const call of message.toolCalls ?? []) {
      core.push({
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: safeParseJson(call.arguments),
      });
    }
    // Thinking blocks replay at their streamed positions; any position past
    // the reconstructed core (merged text blocks) clamps to the end. Blocks
    // captured under a different request prefix are stale: drop them all
    // for this turn rather than replaying a signature Anthropic rejects.
    // Because dropping changes later prefixes, the sequential check drops
    // later stale turns too. Hash-less blocks are manual fixtures and keep
    // the legacy replay behavior.
    const storedThinking = message.thinkingBlocks ?? [];
    let thinking = storedThinking;
    if (storedThinking.some((block) => block.prefixHash !== undefined)) {
      const currentPrefixHash = anthropicPrefixHash(source, converted);
      thinking = storedThinking.every((block) => block.prefixHash === currentPrefixHash)
        ? storedThinking
        : [];
    }
    const blocks: AnthropicBlock[] = [];
    let nextThinking = 0;
    for (let index = 0; index <= core.length; index += 1) {
      while (nextThinking < thinking.length && thinking[nextThinking]!.afterBlocks === index) {
        blocks.push(toAnthropicThinkingBlock(thinking[nextThinking]!));
        nextThinking += 1;
      }
      if (index < core.length) blocks.push(core[index]!);
    }
    while (nextThinking < thinking.length) {
      blocks.push(toAnthropicThinkingBlock(thinking[nextThinking]!));
      nextThinking += 1;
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
      // Per-attempt buffer: a retry must never inherit or duplicate a
      // prior attempt's blocks, and catch needs it to flush on failure.
      const bufferedThinking: ThinkingBlockRecord[] = [];
      let textBlocks = 0;
      try {
        const system = request.messages
          .filter((message) => message.role === 'system')
          .map((message) => message.content)
          .join('\n');
        const tools: AnthropicTool[] = request.tools.map((tool) => ({
          name: tool.function.name,
          description: tool.function.description,
          input_schema: tool.function.parameters,
        }));
        const prefixSource: AnthropicPrefixSource = {
          model: request.model,
          system,
          tools,
        };
        const mappedMessages = toAnthropicMessages(request.messages, prefixSource);
        const prefixHash = anthropicPrefixHash(prefixSource, mappedMessages);
        const body = {
          model: request.model,
          max_tokens: 8192,
          stream: true,
          ...(system ? { system } : {}),
          messages: mappedMessages,
          tools,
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
        const thinkingAcc = new Map<number, ThinkingBlockRecord>();
        // Thinking blocks buffer to end of stream: with more than one
        // text block the loop's single content string would merge them
        // on replay, which changes what preceded a signed block.
        let nonThinkingBlocks = 0;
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
          if (event.type === 'content_block_start' && event.content_block) {
            const blockIndex = event.index ?? 0;
            const started = event.content_block;
            if (started.type === 'tool_use') {
              toolCalls.set(blockIndex, {
                id: started.id,
                name: started.name,
                arguments: '',
              });
              nonThinkingBlocks += 1;
            } else if (started.type === 'thinking') {
              thinkingAcc.set(blockIndex, {
                type: 'thinking',
                thinking: started.thinking ?? '',
                signature: started.signature ?? '',
                afterBlocks: nonThinkingBlocks,
              });
            } else if (started.type === 'redacted_thinking') {
              thinkingAcc.set(blockIndex, {
                type: 'redacted_thinking',
                data: started.data ?? '',
                afterBlocks: nonThinkingBlocks,
              });
            } else {
              nonThinkingBlocks += 1;
              if (started.type === 'text') textBlocks += 1;
            }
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
            if (event.delta?.type === 'thinking_delta' && event.delta.thinking) {
              const accumulator = thinkingAcc.get(event.index ?? 0);
              if (accumulator?.type === 'thinking') accumulator.thinking += event.delta.thinking;
            }
            if (event.delta?.type === 'signature_delta' && event.delta.signature) {
              const accumulator = thinkingAcc.get(event.index ?? 0);
              if (accumulator?.type === 'thinking') accumulator.signature += event.delta.signature;
            }
          }
          if (event.type === 'content_block_stop') {
            const blockIndex = event.index ?? 0;
            const completed = thinkingAcc.get(blockIndex);
            if (completed) {
              thinkingAcc.delete(blockIndex);
              bufferedThinking.push({ ...completed, prefixHash });
            }
          }
          if (event.type === 'message_delta') {
            if (event.usage?.output_tokens !== undefined) {
              outputTokens = event.usage.output_tokens;
            }
            if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
          }
        }

        if (textBlocks <= 1) {
          for (const block of bufferedThinking) {
            yielded = true;
            yield { type: 'thinking_block', block };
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
        const message = error instanceof Error ? error.message : String(error);
        // Decide retry before flushing: a retried attempt restreams, so
        // emitting its buffered blocks too would duplicate them.
        const retry =
          !request.signal.aborted && isRetryable(message) && attempt < maxAttempts && !yielded;
        if (!retry && textBlocks <= 1) {
          for (const block of bufferedThinking) {
            yielded = true;
            yield { type: 'thinking_block', block };
          }
        }
        if (request.signal.aborted) throw new Error('Aborted');
        if (!retry) {
          throw new Error(`LLM request failed: ${message}`);
        }
        await abortableSleep(400 * 2 ** (attempt - 1), request.signal);
      } finally {
        cleanup();
      }
    }
  }
}
