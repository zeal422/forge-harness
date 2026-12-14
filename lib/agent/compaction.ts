import type { AgentMessage, LLMClient } from './types';
import { SUMMARIZER_PROMPT } from './prompts';

export type Summarizer = (messages: AgentMessage[], signal?: AbortSignal) => Promise<string>;

export interface CompactionResult {
  messages: AgentMessage[];
  summary: string | null;
  droppedMessages: number;
}

export interface CompactOptions {
  maxChars?: number;
  keepRecent?: number;
  summarizer: Summarizer;
  /** Run signal: an aborted run must not keep streaming a summary. */
  signal?: AbortSignal;
  /** Compact even when the history fits the budget (manual /compact). */
  force?: boolean;
}

export function historyChars(messages: AgentMessage[]): number {
  return messages.reduce(
    (sum, message) =>
      sum +
      message.content.length +
      (message.toolCalls ?? []).reduce(
        (callSum, call) => callSum + call.arguments.length + call.name.length,
        0,
      ),
    0,
  );
}

export function findCut(messages: AgentMessage[], keepRecent: number): number {
  let start = Math.max(1, messages.length - keepRecent);
  // Never start on a tool result: include its assistant message as well.
  while (start > 1 && messages[start]?.role === 'tool') start -= 1;
  return start;
}

/**
 * Last-resort shrink when nothing can be dropped (the kept window already
 * spans the whole history): truncate the oldest oversized tool results and
 * assistant texts in place until the budget holds. Never touches the newest
 * few messages, so the current turn's context stays intact.
 */
function shrinkInPlace(messages: AgentMessage[], maxChars: number): AgentMessage[] {
  const TOOL_RESULT_CAP = 2_000;
  const TEXT_CAP = 8_000;
  // Keep the newest two messages (the current prompt and last result) intact.
  const protectedTail = Math.min(2, messages.length);
  const next = [...messages];
  for (let index = 1; index < next.length - protectedTail; index += 1) {
    const message = next[index]!;
    if (message.role === 'tool' && message.content.length > TOOL_RESULT_CAP) {
      next[index] = {
        ...message,
        content: `${message.content.slice(0, TOOL_RESULT_CAP)}\n[tool result truncated from ${message.content.length} chars to fit the context budget]`,
      };
    } else if (message.role === 'assistant' && message.content.length > TEXT_CAP) {
      next[index] = {
        ...message,
        content: `${message.content.slice(0, TEXT_CAP)}\n[message truncated]`,
      };
    }
    if (historyChars(next) <= maxChars) break;
  }
  return next;
}

export async function compactHistory(
  messages: AgentMessage[],
  options: CompactOptions,
): Promise<CompactionResult> {
  const maxChars = options.maxChars ?? 160_000;
  const keepRecent = options.keepRecent ?? 12;
  const total = historyChars(messages);
  if (!options.force && total <= maxChars) {
    return { messages, summary: null, droppedMessages: 0 };
  }

  const cut = findCut(messages, keepRecent);
  if (cut <= 1) {
    // Nothing droppable (the window covers everything): degrade gracefully
    // instead of letting the context overflow until the provider rejects it.
    const shrunk = shrinkInPlace(messages, maxChars);
    if (historyChars(shrunk) < total) {
      return {
        messages: shrunk,
        summary: `Context trimmed: oversized older tool results were truncated to fit the ${maxChars}-char budget.`,
        droppedMessages: 0,
      };
    }
    return { messages, summary: null, droppedMessages: 0 };
  }

  const dropped = messages.slice(1, cut);
  let summary: string;
  try {
    const raw = await options.summarizer(dropped, options.signal);
    if (!raw.trim()) throw new Error('Summarizer returned an empty summary.');
    summary = raw.trim().slice(0, 8_000);
  } catch {
    summary = `Older context omitted (${dropped.length} messages, ~${Math.round(
      dropped.reduce((sum, message) => sum + message.content.length, 0) / 1000,
    )}k chars). Ask the user if earlier details are needed.`;
  }

  const summaryMessage: AgentMessage = {
    role: 'user',
    content: `<context-summary>\n${summary.trim()}\n</context-summary>\n\n(Earlier messages were compacted into this summary. Continue the task from here.)`,
  };

  return {
    messages: [messages[0]!, summaryMessage, ...messages.slice(cut)],
    summary,
    droppedMessages: dropped.length,
  };
}

export function createSummarizer(llm: LLMClient, model: string): Summarizer {
  return async (messages, signal) => {
    const transcript = messages
      .map((message) => {
        const content =
          message.content.length > 4000
            ? `${message.content.slice(0, 3500)}\n[truncated]`
            : message.content;
        return `${message.role.toUpperCase()}: ${content}`;
      })
      .join('\n\n')
      .slice(0, 80_000);

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    let text = '';
    try {
      for await (const chunk of llm.stream({
        model,
        messages: [
          { role: 'system', content: SUMMARIZER_PROMPT },
          { role: 'user', content: transcript },
        ],
        tools: [],
        signal: controller.signal,
      })) {
        if (chunk.type === 'text') text += chunk.delta;
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return text.trim();
  };
}
