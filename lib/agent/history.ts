import type { ChatMessage } from '../types';
import { redactText } from '../security/redact';
import { redactStoredToolCall } from './run-secrets';
import type { AgentEvent, AgentMessage, ProviderToolCall } from './types';

export function historyFromMessages(
  messages: ChatMessage[],
  secrets?: ReadonlyArray<string>,
): AgentMessage[] {
  const history: AgentMessage[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      const images = (message.meta.images ?? []).map((image) => ({
        mediaType: image.mediaType,
        data: image.data,
      }));
      // Context-summary contents are error-boundary text, not ordinary
      // user bodies: they redact at this provider-facing rebuild only.
      const content =
        secrets !== undefined && message.content.startsWith('<context-summary>')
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
      id: call.id,
      name: call.tool,
      arguments: JSON.stringify(call.args),
    }));
    if (message.content.trim() || toolCalls.length > 0) {
      history.push({
        role: 'assistant',
        content: message.content,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });
    }
    for (const call of storedCalls) {
      history.push({
        role: 'tool',
        toolCallId: call.id,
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
