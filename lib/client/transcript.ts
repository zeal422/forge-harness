import type {
  ApprovalRequest,
  ChatMessage,
  MessageImage,
  QuestionRequest,
  SessionDetail,
  ToolCallRecord,
} from '@/lib/types';

export interface SessionPayload {
  session: SessionDetail;
  pending?: { approvals: ApprovalRequest[]; questions: QuestionRequest[] };
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function formatCompactChars(chars: number): string {
  if (chars >= 1000) return `${Math.round(chars / 1000)}k chars`;
  return `${chars} chars`;
}

export function composerImagesToMeta(
  images: Array<{ mediaType: string; data: string }>,
): MessageImage[] {
  return images.map((image) => ({ mediaType: image.mediaType, data: image.data }));
}

/**
 * Applies an updater to one message. A concrete id that matches nothing means
 * stale or out-of-order events: leave the transcript alone rather than
 * mis-attributing to the last assistant message. Only a null id falls back to
 * the streaming message.
 */
export function patchMessage(
  messages: ChatMessage[],
  messageId: string | null,
  updater: (message: ChatMessage) => ChatMessage,
): ChatMessage[] {
  if (messageId) {
    const next = messages.map((message) => (message.id === messageId ? updater(message) : message));
    return next.some((message, index) => message !== messages[index]) ? next : messages;
  }
  const next = [...messages];
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const message = next[index]!;
    if (message.role === 'assistant') {
      next[index] = updater(message);
      return next;
    }
  }
  return messages;
}

/**
 * Patches only the record with the matching durable instance id, so a
 * reused provider callId never patches a newer same-session card.
 */
export function patchToolCall(
  messages: ChatMessage[],
  toolCallInstanceId: string,
  updater: (call: ToolCallRecord) => ToolCallRecord,
): ChatMessage[] {
  let changed = false;
  const next = messages.map((message) => {
    if (!message.toolCalls.some((call) => call.toolCallInstanceId === toolCallInstanceId)) {
      return message;
    }
    changed = true;
    return {
      ...message,
      toolCalls: message.toolCalls.map((call) =>
        call.toolCallInstanceId === toolCallInstanceId ? updater(call) : call,
      ),
    };
  });
  return changed ? next : messages;
}

export function hydratePending(pending?: {
  approvals: ApprovalRequest[];
  questions: QuestionRequest[];
}): {
  approvals: Record<string, ApprovalRequest>;
  questions: Record<string, QuestionRequest>;
} {
  const approvals: Record<string, ApprovalRequest> = {};
  for (const approval of pending?.approvals ?? []) {
    approvals[approval.toolCallInstanceId] = approval;
  }
  const questions: Record<string, QuestionRequest> = {};
  for (const question of pending?.questions ?? []) {
    questions[question.toolCallInstanceId] = question;
  }
  return { approvals, questions };
}
