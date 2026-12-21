import type { ChatMessage } from '../types';
import { redactIncompleteCredentialTail, redactText } from '../security/redact';
import { redactContextSummaryContent, redactStoredToolCall } from './run-secrets';
import type { AgentEvent, AgentMessage, ProviderToolCall } from './types';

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
  const providerIds = providerSafeToolIds(instanceIds);
  for (const message of messages) {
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
    if (message.content.trim() || toolCalls.length > 0) {
      history.push({
        role: 'assistant',
        content: assistantContent,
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
