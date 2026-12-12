import type { ChatMessage } from '../types';
import type { AgentEvent, AgentMessage, ProviderToolCall } from './types';

export function historyFromMessages(messages: ChatMessage[]): AgentMessage[] {
  const history: AgentMessage[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      const images = (message.meta.images ?? []).map((image) => ({
        mediaType: image.mediaType,
        data: image.data,
      }));
      history.push({
        role: 'user',
        content: message.content,
        ...(images.length > 0 ? { images } : {}),
      });
      continue;
    }
    if (message.role !== 'assistant') continue;
    const toolCalls: ProviderToolCall[] = message.toolCalls.map((call) => ({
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
    for (const call of message.toolCalls) {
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
