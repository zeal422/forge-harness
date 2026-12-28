import type {
  ChatMessage,
  MessageMeta,
  ResponsesOutputItemRecord,
  ThinkingBlockRecord,
  TokenUsage,
} from '../types';
import { redactIncompleteCredentialTail, redactText } from '../security/redact';
import { resolveRunSecrets } from './loop-redaction';
import { redactContextSummaryContent, redactStoredToolCall } from './run-secrets';
import type { RunDeps } from './run-types';
import type { HarnessStore } from '../db';
import type { AgentEvent, AgentMessage, LLMChunk, ProviderToolCall } from './types';

/** Fresh zero token accumulator for a run. */
export function zeroUsage(): TokenUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

/** Adds one turn's usage sample into a run accumulator. */
export function addUsage(total: TokenUsage, usage: TokenUsage | undefined): void {
  if (!usage) return;
  total.promptTokens += usage.promptTokens;
  total.completionTokens += usage.completionTokens;
  total.totalTokens = total.promptTokens + total.completionTokens;
}

/**
 * Replay-state fields for persisted meta and rebuilt history, present only
 * when the turn captured any. Shared by the loop (write) and the rebuild
 * (read) so the two sides cannot drift on presence semantics.
 */
export function replayStateFields(state: {
  thinkingBlocks: ThinkingBlockRecord[];
  responsesOutput: ResponsesOutputItemRecord[];
}): Pick<MessageMeta, 'thinkingBlocks' | 'responsesOutput'> {
  return {
    ...(state.thinkingBlocks.length > 0 ? { thinkingBlocks: state.thinkingBlocks } : {}),
    ...(state.responsesOutput.length > 0 ? { responsesOutput: state.responsesOutput } : {}),
  };
}

/** Everything one streamed turn accumulates before it is persisted and replayed. */
export interface TurnAccumulator {
  text: string;
  reasoning: string;
  thinkingBlocks: ThinkingBlockRecord[];
  responsesOutput: ResponsesOutputItemRecord[];
  toolCalls: ProviderToolCall[];
  turnUsage: TokenUsage | undefined;
}

export function newTurnAccumulator(): TurnAccumulator {
  return {
    text: '',
    reasoning: '',
    thinkingBlocks: [],
    responsesOutput: [],
    toolCalls: [],
    turnUsage: undefined,
  };
}

/**
 * Folds one streamed chunk into the turn accumulator. Text and reasoning
 * buffer to turn end because per-chunk redaction misses split secrets.
 */
export function accumulateChunk(acc: TurnAccumulator, chunk: LLMChunk): void {
  if (chunk.type === 'text') {
    acc.text += chunk.delta;
  } else if (chunk.type === 'reasoning') {
    acc.reasoning += chunk.delta;
  } else if (chunk.type === 'thinking_block') {
    acc.thinkingBlocks.push(chunk.block);
  } else if (chunk.type === 'responses_output') {
    acc.responsesOutput.push(chunk.item);
  } else if (chunk.type === 'tool_call') {
    acc.toolCalls.push(chunk.call);
  } else if (chunk.type === 'usage') {
    acc.turnUsage = chunk.usage;
  }
}

// Opaque Responses fields exempt from rebuild redaction: they carry item
// identity and encrypted reasoning, never readable secret-bearing text.
const RESPONSES_REDACT_EXEMPT_KEYS = new Set([
  'id',
  'call_id',
  'encrypted_content',
  'type',
  'status',
  'role',
]);

function redactResponsesValue(value: unknown, secrets: ReadonlyArray<string>): unknown {
  if (typeof value === 'string') return redactText(value, { secrets });
  if (Array.isArray(value)) return value.map((entry) => redactResponsesValue(entry, secrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = RESPONSES_REDACT_EXEMPT_KEYS.has(key)
        ? entry
        : redactResponsesValue(entry, secrets);
    }
    return out;
  }
  return value;
}

/**
 * Drops persisted Responses items that cannot replay: non-objects,
 * typeless items, and types Forge does not replay. Function_call items
 * pass through here even when malformed; the remap normalizes their
 * fields positionally instead of dropping them (dropping would orphan
 * the paired tool output).
 */
export function sanitizeResponsesOutput(
  items: ResponsesOutputItemRecord[],
): ResponsesOutputItemRecord[] {
  return items.filter(
    (item) =>
      item !== null &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      (item.type === 'reasoning' || item.type === 'message' || item.type === 'function_call'),
  );
}

/** Redacted copy of stored Responses output items for secrets-aware rebuilds. */
export function redactResponsesOutput(
  items: ResponsesOutputItemRecord[],
  secrets: ReadonlyArray<string>,
): ResponsesOutputItemRecord[] {
  return items.map((item) => redactResponsesValue(item, secrets) as ResponsesOutputItemRecord);
}

/** Redacted outward copy of streamed text, with the incomplete-tail guard. */
export function redactedStreamCopy(value: string, secrets: ReadonlyArray<string>): string {
  if (!value) return '';
  return redactIncompleteCredentialTail(redactText(value, { secrets }), secrets);
}

/**
 * Drops a turn's whole thinking set when any block carries a configured
 * secret. Editing a signed block would break its signature, so dropping
 * is the only treatment that keeps both the secret out of storage and
 * the remaining replay valid. Redacted-thinking data is opaque, so it
 * matches on exact configured-secret substrings only.
 */
export function dropSecretThinkingBlocks(
  blocks: ThinkingBlockRecord[],
  secrets: ReadonlyArray<string> | undefined,
): ThinkingBlockRecord[] {
  if (blocks.length === 0 || !secrets || secrets.length === 0) return blocks;
  const tainted = blocks.some((block) =>
    block.type === 'thinking'
      ? redactedStreamCopy(block.thinking, secrets) !== block.thinking
      : secrets.some((secret) => secret.length > 0 && block.data.includes(secret)),
  );
  return tainted ? [] : blocks;
}

/**
 * Persists a stream-interrupted turn's accumulator: redacted text content
 * plus redacted reasoning/replay meta, and emits the redacted partial
 * text delta. Shared by the abort and error paths so partial state
 * survives identically either way. Returns nothing; callers branch on
 * abort vs rethrow themselves.
 */
export function persistPartialTurn(args: {
  store: HarnessStore | undefined;
  emit: (event: AgentEvent) => void;
  messageId: string;
  acc: TurnAccumulator;
  model: string;
  deps: RunDeps;
  observed: Set<string>;
  force: boolean;
  durationMs: number;
}): void {
  const secrets = resolveRunSecrets(args.deps, args.force, args.observed);
  const redactedText = redactedStreamCopy(args.acc.text, secrets);
  const redactedReasoning = args.acc.reasoning
    ? redactedStreamCopy(args.acc.reasoning, secrets)
    : '';
  args.store?.updateMessage(args.messageId, {
    content: redactedText,
    meta: {
      model: args.model,
      durationMs: args.durationMs,
      ...(redactedReasoning ? { reasoningContent: redactedReasoning } : {}),
      ...replayStateFields({
        ...args.acc,
        thinkingBlocks: dropSecretThinkingBlocks(args.acc.thinkingBlocks, secrets),
        responsesOutput: redactResponsesOutput(args.acc.responsesOutput, secrets),
      }),
    },
  });
  if (redactedText) {
    safeEmit(args.emit, { type: 'text_delta', messageId: args.messageId, delta: redactedText });
  }
}

/**
 * Maps persisted row ids to unique provider-safe tool ids. Anthropic
 * requires `^[a-zA-Z0-9_-]+$`; a duplicate row id such as `shared#2`
 * cannot ride verbatim. Keyed by the durable instance id (never by
 * suffix parsing a provider id); collisions against every assigned id
 * get deterministic suffixes so distinct rows never alias. Mapped ids
 * exist only in provider payloads; client ids stay exact.
 */
export function providerSafeToolIds(instanceIds: Iterable<string>): Map<string, string> {
  const assigned = new Map<string, string>();
  const used = new Set<string>();
  for (const instanceId of instanceIds) {
    if (assigned.has(instanceId)) continue;
    const base = instanceId.replace(/[^A-Za-z0-9_-]/g, '_') || 'call';
    let candidate = base;
    for (let attempt = 2; used.has(candidate); attempt += 1) {
      candidate = `${base}_${attempt}`;
    }
    used.add(candidate);
    assigned.set(instanceId, candidate);
  }
  return assigned;
}

export function historyFromMessages(
  messages: ChatMessage[],
  secrets?: ReadonlyArray<string>,
): AgentMessage[] {
  const history: AgentMessage[] = [];
  // One map for the whole rebuild so a call and its result pair up and
  // two rows normalizing to the same safe id never alias.
  const instanceIds: string[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const call of message.toolCalls) {
      instanceIds.push(call.toolCallInstanceId ?? call.id);
    }
  }
  // Synthetic keys for Responses function_call items with no stored row
  // (aborted parallel turns). Appended after every stored id so existing
  // assignments never shift; each key is unique per missing item because
  // a raw call_id alone cannot distinguish duplicates across turns.
  const syntheticKeysByMessage: string[][] = messages.map(() => []);
  messages.forEach((message, messageIndex) => {
    if (message.role !== 'assistant') return;
    const functionItems = sanitizeResponsesOutput(message.meta.responsesOutput ?? []).filter(
      (item) => item.type === 'function_call',
    );
    const keys = functionItems
      .slice(message.toolCalls.length)
      .map(
        (item, missingIndex) =>
          `${messageIndex}:${typeof item.call_id === 'string' ? item.call_id : 'call'}#missing${missingIndex}`,
      );
    syntheticKeysByMessage[messageIndex] = keys;
    instanceIds.push(...keys);
  });
  const providerIds = providerSafeToolIds(instanceIds);
  let messageIndex = -1;
  for (const message of messages) {
    messageIndex += 1;
    if (message.role === 'user') {
      const images = (message.meta.images ?? []).map((image) => ({
        mediaType: image.mediaType,
        data: image.data,
      }));
      // Every user body redacts standard at this provider-facing rebuild;
      // context-summary contents additionally get the opt-in tail guard.
      const content =
        secrets !== undefined && message.content.startsWith('<context-summary>')
          ? redactContextSummaryContent(message.content, secrets)
          : secrets !== undefined
            ? redactText(message.content, { secrets })
            : message.content;
      history.push({
        role: 'user',
        content,
        ...(images.length > 0 ? { images } : {}),
      });
      continue;
    }
    if (message.role !== 'assistant') continue;
    // Secrets-aware rebuilds replay stored rows through the one shared
    // exemption contract so history cannot drift from serialization.
    const storedCalls =
      secrets !== undefined
        ? message.toolCalls.map((call) => redactStoredToolCall(call, secrets))
        : message.toolCalls;
    const toolCalls: ProviderToolCall[] = storedCalls.map((call) => ({
      id: providerIds.get(call.toolCallInstanceId ?? call.id)!,
      name: call.tool,
      arguments: JSON.stringify(call.args),
    }));
    const assistantContent =
      secrets !== undefined
        ? redactIncompleteCredentialTail(redactText(message.content, { secrets }), secrets)
        : message.content;
    // Persisted reasoning already redacted at write time; a secrets-aware
    // rebuild redacts again so a rotated-in secret cannot replay raw.
    const storedReasoning = message.meta.reasoningContent;
    const reasoningContent =
      storedReasoning === undefined
        ? undefined
        : secrets !== undefined
          ? redactIncompleteCredentialTail(redactText(storedReasoning, { secrets }), secrets)
          : storedReasoning;
    // Thinking blocks replay verbatim on secrets-aware rebuilds unless a
    // block carries a configured secret: any edit invalidates the
    // Anthropic signature, so a tainted set drops whole instead.
    // Responses items are not signed, so their readable strings redact
    // like stored tool calls while ids and encrypted reasoning stay intact.
    const storedThinking = message.meta.thinkingBlocks?.length
      ? dropSecretThinkingBlocks(message.meta.thinkingBlocks, secrets)
      : undefined;
    const thinkingBlocks = storedThinking?.length ? storedThinking : undefined;
    const sanitizedResponses = sanitizeResponsesOutput(message.meta.responsesOutput ?? []);
    const storedResponses = sanitizedResponses.length > 0 ? sanitizedResponses : undefined;
    const storedResponsesOutput =
      storedResponses === undefined
        ? undefined
        : secrets !== undefined
          ? redactResponsesOutput(storedResponses, secrets)
          : storedResponses;
    // Rewrite function_call call_ids to the same mapped ids the paired
    // tool messages carry. Providers may reuse call ids across turns
    // (stored rows suffix duplicates), so correspondence is positional:
    // stored-prefix items take their row's mapped id, missing-suffix
    // items take their synthetic key's mapped id. Items are cloned, never
    // mutated; id/encrypted_content and all other fields stay untouched.
    const syntheticKeys = syntheticKeysByMessage[messageIndex]!;
    let responsesOutput = storedResponsesOutput;
    const syntheticMappedIds: string[] = [];
    if (storedResponsesOutput) {
      let functionIndex = -1;
      responsesOutput = storedResponsesOutput.map((item) => {
        if (item.type !== 'function_call') return { ...item };
        functionIndex += 1;
        const isStored = functionIndex < storedCalls.length;
        const mappedId = isStored
          ? providerIds.get(
              storedCalls[functionIndex]!.toolCallInstanceId ?? storedCalls[functionIndex]!.id,
            )!
          : providerIds.get(syntheticKeys[functionIndex - storedCalls.length]!)!;
        if (!isStored) syntheticMappedIds.push(mappedId);
        return {
          ...item,
          call_id: mappedId,
          name:
            typeof item.name === 'string'
              ? item.name
              : isStored
                ? storedCalls[functionIndex]!.tool
                : 'unknown',
          arguments:
            typeof item.arguments === 'string'
              ? item.arguments
              : isStored
                ? toolCalls[functionIndex]!.arguments
                : '{}',
        };
      });
    }
    // A run aborted between parallel Responses calls persists every
    // function_call item but only the executed calls' rows. Execution
    // order matches streamed item order, so the missing calls are exactly
    // the suffix past stored rows. They synthesize as paired entries: an
    // assistant tool call plus an interrupted tool message below, sharing
    // the mapped synthetic id so every serializer stays paired.
    const missingFunctionItems = responsesOutput
      ? responsesOutput.filter((item) => item.type === 'function_call').slice(storedCalls.length)
      : [];
    // Remapped items are normalized (string name/arguments always), so
    // synthesized entries can take the fields directly.
    missingFunctionItems.forEach((item, missingIndex) => {
      toolCalls.push({
        id: syntheticMappedIds[missingIndex]!,
        name: item.name as never,
        arguments: item.arguments as string,
      });
    });
    if (
      message.content.trim() ||
      toolCalls.length > 0 ||
      reasoningContent ||
      thinkingBlocks ||
      responsesOutput
    ) {
      history.push({
        role: 'assistant',
        content: assistantContent,
        ...(reasoningContent ? { reasoningContent } : {}),
        ...(thinkingBlocks ? { thinkingBlocks } : {}),
        ...(responsesOutput ? { responsesOutput } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });
    }
    for (const call of storedCalls) {
      history.push({
        role: 'tool',
        toolCallId: providerIds.get(call.toolCallInstanceId ?? call.id)!,
        name: call.tool,
        content:
          call.result ??
          (call.status === 'interrupted'
            ? 'Interrupted: this tool did not finish.'
            : 'No result recorded.'),
      });
    }
    missingFunctionItems.forEach((item, missingIndex) => {
      history.push({
        role: 'tool',
        toolCallId: syntheticMappedIds[missingIndex]!,
        name: item.name as string,
        content: 'Interrupted: this tool did not finish.',
      });
    });
  }
  return history;
}

/** Emits without letting a disconnected client abort the run. */
export function safeEmit(emit: (event: AgentEvent) => void, event: AgentEvent): void {
  try {
    emit(event);
  } catch {
    // The client disconnected; the run continues so tool state stays consistent.
  }
}
