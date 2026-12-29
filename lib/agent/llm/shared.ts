import type { AgentMessage } from '../types';
import type { ApiKeyCredential, OAuthCredential, ProviderPreset } from '../../providers/types';

export interface ProviderImage {
  /** Image media type (png, jpeg, webp, gif); never user-controlled beyond the allowlist. */
  mediaType: string;
  /** Base64-encoded image bytes (no data: prefix). */
  data: string;
}

export interface ProviderMessage {
  role: string;
  content: string | Array<Record<string, unknown>>;
  /** Echoed provider reasoning (DeepSeek requires it after tool calls). */
  reasoning_content?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

/**
 * Maps history to Chat Completions messages. `reasoning_content` echoes
 * only when the endpoint declared it expects the field; strict gateways
 * reject unrecognized message fields, so the default is to omit it.
 */
export function toProviderMessages(
  messages: AgentMessage[],
  options: { echoReasoningContent?: boolean } = {},
): ProviderMessage[] {
  const out: ProviderMessage[] = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      out.push({
        role: 'tool',
        content: message.content,
        tool_call_id: message.toolCallId,
      });
      continue;
    }
    const images = message.role === 'user' ? (message.images ?? []) : [];
    const base: ProviderMessage = {
      role: message.role,
      content:
        images.length > 0
          ? [
              ...images.map((image) => ({
                type: 'image_url',
                image_url: { url: `data:${image.mediaType};base64,${image.data}` },
              })),
              ...(message.content ? [{ type: 'text', text: message.content }] : []),
            ]
          : message.content,
    };
    if (options.echoReasoningContent && message.role === 'assistant' && message.reasoningContent) {
      base.reasoning_content = message.reasoningContent;
    }
    if (message.toolCalls && message.toolCalls.length > 0) {
      base.tool_calls = message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function' as const,
        function: { name: call.name, arguments: call.arguments },
      }));
    }
    // A reasoning-only assistant whose reasoning does not echo would send
    // an empty message strict gateways reject; omit it instead.
    if (
      message.role === 'assistant' &&
      message.content === '' &&
      !message.toolCalls?.length &&
      !base.reasoning_content
    ) {
      continue;
    }
    out.push(base);
  }
  return out;
}

export interface ToolAccumulator {
  id?: string;
  name?: string;
  arguments: string;
}

export interface ToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/**
 * Accumulates streamed tool-call deltas. Deltas are keyed by the call id when
 * the provider sends one; index-only continuations join the bucket they
 * opened. Some servers stream parallel calls with ids but no `index`, and
 * keying by index alone would concatenate their argument strings into one
 * bogus call.
 */
export class ToolCallAccumulators {
  private byKey = new Map<string, ToolAccumulator>();
  private indexToKey = new Map<number, string>();
  private lastIndexKey: string | null = null;
  /** Total streamed argument characters, for usage estimation. */
  totalArgumentChars = 0;

  add(call: ToolCallDelta): void {
    let key: string;
    if (call.id) {
      key = call.id;
      if (call.index !== undefined) this.indexToKey.set(call.index, key);
      else this.lastIndexKey = key;
    } else if (call.index !== undefined && this.indexToKey.has(call.index)) {
      key = this.indexToKey.get(call.index)!;
    } else if (this.lastIndexKey) {
      // A continuation whose index was never mapped joins the last id-opened
      // bucket (some servers omit the index on the first delta of a call).
      key = this.lastIndexKey;
      if (call.index !== undefined) this.indexToKey.set(call.index, key);
    } else {
      key = `idx:${call.index ?? 0}`;
    }
    const accumulator = this.byKey.get(key) ?? { arguments: '' };
    if (call.id && !accumulator.id) accumulator.id = call.id;
    if (call.function?.name && !accumulator.name) accumulator.name = call.function.name;
    if (call.function?.arguments) {
      accumulator.arguments += call.function.arguments;
      this.totalArgumentChars += call.function.arguments.length;
    }
    this.byKey.set(key, accumulator);
  }

  values(): ToolAccumulator[] {
    return [...this.byKey.values()];
  }
}

export type ProviderAuth = ApiKeyCredential | OAuthCredential | { kind: 'none' };

function setHeader(headers: Record<string, string>, name: string, value: string): void {
  // Fetch header names are case-insensitive; drop any differently-cased
  // duplicate so the later value is the only one sent.
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
  }
  headers[name] = value;
}

/**
 * Headers for provider API requests only: defaults first, preset static
 * headers override them, auth last. Never used on OAuth token endpoints.
 */
export function providerRequestHeaders(
  preset: ProviderPreset,
  auth: ProviderAuth,
): Record<string, string> {
  const headers: Record<string, string> = {};
  setHeader(headers, 'Content-Type', 'application/json');
  setHeader(headers, 'User-Agent', 'forge-harness');
  if (preset.kind === 'anthropic') setHeader(headers, 'anthropic-version', '2023-06-01');
  for (const [name, value] of Object.entries(preset.headers ?? {})) {
    setHeader(headers, name, value);
  }
  if (auth.kind === 'api-key') {
    if (preset.kind === 'anthropic') setHeader(headers, 'x-api-key', auth.apiKey);
    else setHeader(headers, 'Authorization', `Bearer ${auth.apiKey}`);
  } else if (auth.kind === 'oauth') {
    setHeader(headers, 'Authorization', `Bearer ${auth.accessToken}`);
  }
  return headers;
}

const RETRYABLE = /429|rate limit|timeout|ECONNRESET|ECONNREFUSED|fetch failed|network|5\d\d/i;

export function isRetryable(message: string): boolean {
  return RETRYABLE.test(message);
}

export function abortableSignal(signal: AbortSignal): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener('abort', onAbort, { once: true });
  return { controller, cleanup: () => signal.removeEventListener('abort', onAbort) };
}

/** Backoff sleep that rejects promptly on abort instead of after the delay. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Parses an SSE HTTP body and yields each `data:` payload. Frames are
 * delimited by a blank line and may carry several `data:` lines (joined with
 * a newline per the SSE spec). Whatever remains when the socket closes is
 * flushed instead of dropped, so a provider that omits the trailing newline
 * cannot silently lose the final usage or tool-call delta frame.
 */
export async function* ssePayloads(
  response: Response,
  signal: AbortSignal,
): AsyncGenerator<string, void, unknown> {
  if (!response.body) throw new Error('The model endpoint returned an empty stream.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const onAbort = () => {
    reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });

  const extractFrames = function* (incoming: string): Generator<string> {
    // Normalizing on the accumulated buffer (not per chunk) keeps a \r\n
    // split across chunk boundaries intact; a lone trailing \r stays parked
    // until its \n arrives.
    buffer += incoming;
    buffer = buffer.replace(/\r\n/g, '\n');
    let separator = buffer.indexOf('\n\n');
    while (separator >= 0) {
      const block = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      separator = buffer.indexOf('\n\n');
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        const trimmed = line.replace(/\r$/, '');
        if (trimmed.startsWith('data:')) dataLines.push(trimmed.slice(5).trimStart());
      }
      if (dataLines.length === 0) continue;
      const payload = dataLines.join('\n').trim();
      if (!payload || payload === '[DONE]') continue;
      yield payload;
    }
  };

  try {
    while (true) {
      if (signal.aborted) throw new Error('Aborted');
      const { done, value } = await reader.read();
      if (done) break;
      yield* extractFrames(decoder.decode(value, { stream: true }));
    }
    // Flush the decoder and close any final frame the provider ended without
    // a blank line, instead of dropping it on the floor.
    yield* extractFrames(decoder.decode());
    const residual = buffer;
    buffer = '';
    yield* extractFrames(`${residual}\n\n`);
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      await reader.cancel();
    } catch {
      // The stream may already be closed or locked elsewhere.
    }
    reader.releaseLock();
  }
  if (signal.aborted) throw new Error('Aborted');
}

export async function readErrorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === 'string') return parsed.error;
    if (parsed.error?.message) return parsed.error.message;
    if (parsed.message) return parsed.message;
  } catch {
    // Not JSON; fall back to the raw text below.
  }
  return text.slice(0, 300) || `HTTP ${response.status}`;
}

export function estimatePromptTokens(messages: AgentMessage[]): number {
  // Images count as a fixed allowance per picture plus the text cost; the
  // estimate only feeds stats when the provider sends no usage frame.
  const imageCount = messages.reduce((sum, message) => sum + (message.images?.length ?? 0), 0);
  const textChars = messages.reduce((sum, message) => sum + message.content.length, 0);
  return Math.ceil(textChars / 4) + imageCount * 1000;
}

export interface ChatChunkChoice {
  delta?: {
    content?: string | null;
    reasoning_content?: string | null;
    tool_calls?: Array<{
      index?: number;
      id?: string;
      type?: string;
      function?: { name?: string; arguments?: string };
    }>;
  };
  finish_reason?: string | null;
}

export interface ChatChunk {
  choices?: ChatChunkChoice[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  error?: { message?: string } | string;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
