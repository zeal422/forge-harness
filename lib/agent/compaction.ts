import type { AgentMessage, LLMClient } from './types';
import { SUMMARIZER_PROMPT } from './prompts';
import { DEFAULT_MAX_HISTORY_CHARS } from '../utils';

export type Summarizer = (messages: AgentMessage[], signal?: AbortSignal) => Promise<string>;

/** Re-exported so existing server imports keep one source of truth in lib/utils. */
export { DEFAULT_MAX_HISTORY_CHARS };

export type CompactionOverBudgetReason =
  'preflight-over-budget' | 'post-summary-over-budget' | 'trim-over-budget';

export type CompactionResult =
  | {
      status: 'unchanged';
      messages: AgentMessage[];
      summary: null;
      droppedMessages: 0;
      trimmedMessages: 0;
      charsBefore: number;
      charsAfter: number;
    }
  | {
      status: 'compacted' | 'trimmed';
      messages: AgentMessage[];
      summary: string;
      droppedMessages: number;
      trimmedMessages: number;
      charsBefore: number;
      charsAfter: number;
    }
  | {
      status: 'over-budget';
      messages: AgentMessage[];
      summary: null;
      droppedMessages: number;
      trimmedMessages: number;
      charsBefore: number;
      charsAfter: number;
      reason: CompactionOverBudgetReason;
    };

/** Renders the persisted summary wrapper shared by every compaction path. */
export function contextSummaryContent(summary: string): string {
  return `<context-summary>\n${summary.trim()}\n</context-summary>\n\n(Earlier messages were compacted into this summary. Continue the task from here.)`;
}

function validateMaxChars(maxChars: number): void {
  if (typeof maxChars !== 'number' || !Number.isInteger(maxChars) || maxChars < 0) {
    throw new RangeError('maxChars must be a finite, non-negative integer.');
  }
}

function validateKeepRecent(keepRecent: number): void {
  if (typeof keepRecent !== 'number' || !Number.isInteger(keepRecent) || keepRecent < 1) {
    throw new RangeError('keepRecent must be a positive integer.');
  }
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

/**
 * Serialized history size for budget decisions. Reasoning and provider
 * replay state count at full transmitted length: they are never trimmed
 * (verbatim/signed replay), so a turn carrying only replay state must be
 * able to push the history over budget on its own. Such turns leave only
 * by whole-turn compaction drops or an over-budget error.
 */
export function historyChars(messages: AgentMessage[]): number {
  return messages.reduce(
    (sum, message) =>
      sum +
      message.content.length +
      (message.reasoningContent?.length ?? 0) +
      (message.thinkingBlocks ?? []).reduce(
        (blockSum, block) =>
          blockSum +
          (block.type === 'thinking'
            ? block.thinking.length + block.signature.length + (block.prefixHash?.length ?? 0)
            : block.data.length + (block.prefixHash?.length ?? 0)),
        0,
      ) +
      (message.responsesOutput ?? []).reduce(
        (itemSum, item) => itemSum + JSON.stringify(item).length,
        0,
      ) +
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
 * Bounds one candidate by truncating the oldest oversized tool results and
 * assistant texts until the budget holds. Never touches the system slot,
 * user messages, tool-call arguments, or the newest two messages, so the
 * current turn's context and every tool pair stay intact. A candidate that
 * already fits is returned as-is with a zero count.
 */
function trimCandidate(
  messages: AgentMessage[],
  maxChars: number,
): { messages: AgentMessage[]; trimmedMessages: number } {
  if (historyChars(messages) <= maxChars) return { messages, trimmedMessages: 0 };
  const TOOL_RESULT_CAP = 2_000;
  const TEXT_CAP = 8_000;
  // Keep the newest two messages (the current prompt and last result) intact.
  const protectedTail = Math.min(2, messages.length);
  // The marker counts toward the cap, and a replacement is only applied
  // when it is actually shorter, so trimming can never grow a message.
  // Candidates run largest-saving first: one oversized tool result can
  // carry the whole reduction without touching an assistant text that is
  // only slightly over its cap.
  const candidates: Array<{ index: number; replacement: string; savings: number }> = [];
  for (let index = 1; index < messages.length - protectedTail; index += 1) {
    const message = messages[index]!;
    let replacement: string | null = null;
    if (message.role === 'tool' && message.content.length > TOOL_RESULT_CAP) {
      const marker = `\n[tool result truncated from ${message.content.length} chars to fit the context budget]`;
      replacement = message.content.slice(0, Math.max(0, TOOL_RESULT_CAP - marker.length)) + marker;
    } else if (message.role === 'assistant' && message.content.length > TEXT_CAP) {
      const marker = '\n[message truncated]';
      replacement = message.content.slice(0, Math.max(0, TEXT_CAP - marker.length)) + marker;
    }
    if (replacement !== null && replacement.length < message.content.length) {
      candidates.push({
        index,
        replacement,
        savings: message.content.length - replacement.length,
      });
    }
  }
  candidates.sort((a, b) => b.savings - a.savings || a.index - b.index);
  const next = [...messages];
  let trimmedMessages = 0;
  for (const candidate of candidates) {
    next[candidate.index] = { ...next[candidate.index]!, content: candidate.replacement };
    trimmedMessages += 1;
    if (historyChars(next) <= maxChars) break;
  }
  return { messages: next, trimmedMessages };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Compaction aborted.');
}

export async function compactHistory(
  messages: AgentMessage[],
  options: CompactOptions,
): Promise<CompactionResult> {
  // Strict undefined checks: a null from a JS caller is invalid input for
  // the validators to reject, not a silent request for the defaults.
  const maxChars = options.maxChars === undefined ? DEFAULT_MAX_HISTORY_CHARS : options.maxChars;
  const keepRecent = options.keepRecent === undefined ? 12 : options.keepRecent;
  validateMaxChars(maxChars);
  validateKeepRecent(keepRecent);
  // An aborted run must not produce any compaction outcome: callers settle
  // on signal.aborted, so a success here would emit a compaction card and
  // start an assistant turn on a dead stream.
  throwIfAborted(options.signal);
  const charsBefore = historyChars(messages);
  const unchanged = (): CompactionResult => ({
    status: 'unchanged',
    messages,
    summary: null,
    droppedMessages: 0,
    trimmedMessages: 0,
    charsBefore,
    charsAfter: charsBefore,
  });
  if (!options.force && charsBefore <= maxChars) return unchanged();

  const cut = findCut(messages, keepRecent);
  if (cut <= 1) {
    // Nothing droppable (the window covers everything): trimming is the
    // only lever, and it must verifiably reach the budget before any
    // success is reported.
    const trimmed = trimCandidate(messages, maxChars);
    const charsAfter = historyChars(trimmed.messages);
    if (charsAfter <= maxChars) {
      if (trimmed.trimmedMessages === 0) return unchanged();
      return {
        status: 'trimmed',
        messages: trimmed.messages,
        summary: `Context trimmed: ${trimmed.trimmedMessages} oversized older message${trimmed.trimmedMessages === 1 ? '' : 's'} truncated to fit the ${maxChars}-character budget.`,
        droppedMessages: 0,
        trimmedMessages: trimmed.trimmedMessages,
        charsBefore,
        charsAfter,
      };
    }
    return {
      status: 'over-budget',
      messages: trimmed.messages,
      summary: null,
      droppedMessages: 0,
      trimmedMessages: trimmed.trimmedMessages,
      charsBefore,
      charsAfter,
      reason: 'trim-over-budget',
    };
  }

  // Preflight floor: the smallest candidate that could ever be sent. If
  // even that exceeds the budget, no summarizer call can fix it.
  const keptTail = messages.slice(cut);
  const skeleton: AgentMessage[] = [
    messages[0]!,
    { role: 'user', content: contextSummaryContent('') },
    ...keptTail,
  ];
  const trimmedSkeleton = trimCandidate(skeleton, maxChars);
  const skeletonChars = historyChars(trimmedSkeleton.messages);
  if (skeletonChars > maxChars) {
    return {
      status: 'over-budget',
      messages: trimmedSkeleton.messages,
      summary: null,
      droppedMessages: cut - 1,
      trimmedMessages: trimmedSkeleton.trimmedMessages,
      charsBefore,
      charsAfter: skeletonChars,
      reason: 'preflight-over-budget',
    };
  }

  const dropped = messages.slice(1, cut);
  let summary: string;
  try {
    const raw = await options.summarizer(dropped, options.signal);
    if (!raw.trim()) throw new Error('Summarizer returned an empty summary.');
    // The returned summary stays whole so callers can redact before any
    // slicing of their own; only the history candidate below is capped.
    summary = raw.trim();
  } catch (error) {
    // Abort is not a summarizer failure to paper over with the fallback:
    // rethrow so the caller settles as aborted instead of compacted.
    if (options.signal?.aborted) throw error;
    summary = `Older context omitted (${dropped.length} messages, ~${Math.round(
      dropped.reduce((sum, message) => sum + message.content.length, 0) / 1000,
    )}k chars). Ask the user if earlier details are needed.`;
  }
  // A summarizer may abort the signal and still return a summary.
  throwIfAborted(options.signal);

  const candidate: AgentMessage[] = [
    messages[0]!,
    // The 8,000 cap protects history size only; the returned `summary`
    // stays whole for caller-side redaction-before-slicing.
    { role: 'user', content: contextSummaryContent(summary.slice(0, 8_000)) },
    ...keptTail,
  ];
  const trimmedFinal = trimCandidate(candidate, maxChars);
  const charsAfter = historyChars(trimmedFinal.messages);
  if (charsAfter <= maxChars) {
    return {
      status: 'compacted',
      messages: trimmedFinal.messages,
      summary,
      droppedMessages: dropped.length,
      trimmedMessages: trimmedFinal.trimmedMessages,
      charsBefore,
      charsAfter,
    };
  }
  return {
    status: 'over-budget',
    messages: trimmedFinal.messages,
    summary: null,
    droppedMessages: dropped.length,
    trimmedMessages: trimmedFinal.trimmedMessages,
    charsBefore,
    charsAfter,
    reason: 'post-summary-over-budget',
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
