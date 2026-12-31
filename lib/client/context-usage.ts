import type { ChatMessage } from '@/lib/types';
import { DEFAULT_MAX_HISTORY_CHARS, estimateCharsToTokens } from '@/lib/utils';

/**
 * Client-visible history estimate for the composer context display.
 *
 * The numerator mirrors `historyChars(historyFromMessages(messages))` for
 * everything the client can see: user and assistant content, tool names
 * plus stringified arguments, and tool result text (with the same
 * fallbacks history rebuild emits). Server-only replay state (reasoning,
 * signed thinking blocks, Responses output), the assembled per-run
 * system prompt and prompt context, and images are not visible here and
 * are excluded, so the estimate can understate a real request.
 */

export type ContextUsageStatus = 'normal' | 'warn' | 'danger';

export interface ContextUsageCategory {
  key: 'user' | 'assistant' | 'toolCalls' | 'toolResults';
  label: string;
  chars: number;
  tokens: number;
}

export interface ContextUsageShare {
  /** Raw percent of the denominator, honest above 100. */
  percent: number;
  /** Percent capped at 100 for bars and rings. */
  visualPercent: number;
  status: ContextUsageStatus;
  /** Denominator minus estimate, negative when over. */
  remainingTokens: number;
}

export interface ContextUsage {
  estimatedChars: number;
  estimatedTokens: number;
  categories: ContextUsageCategory[];
  /** History budget in characters, from the shared compaction constant. */
  historyBudgetChars: number;
  /** History budget converted at the display estimate rate. */
  historyBudgetTokens: number;
  history: ContextUsageShare;
  limitTokens: number | null;
  model: ContextUsageShare | null;
}

function shareFor(estimatedTokens: number, denominatorTokens: number): ContextUsageShare {
  const percent =
    denominatorTokens > 0 ? Math.round((estimatedTokens / denominatorTokens) * 100) : 0;
  return {
    percent,
    visualPercent: Math.min(100, percent),
    status: percent >= 90 ? 'danger' : percent >= 70 ? 'warn' : 'normal',
    remainingTokens: denominatorTokens - estimatedTokens,
  };
}

/** Result text history rebuild sends for a call with no recorded result. */
export function toolResultHistoryText(call: { result: string | null; status: string }): string {
  return (
    call.result ??
    (call.status === 'interrupted'
      ? 'Interrupted: this tool did not finish.'
      : 'No result recorded.')
  );
}

export function computeContextUsage(
  messages: ChatMessage[],
  limitTokens: number | null,
): ContextUsage {
  const charsByKey: Record<ContextUsageCategory['key'], number> = {
    user: 0,
    assistant: 0,
    toolCalls: 0,
    toolResults: 0,
  };
  for (const message of messages) {
    // History rebuild skips stored system messages; the per-run system
    // slot is assembled server-side and never counted here.
    if (message.role === 'user') charsByKey.user += message.content.length;
    if (message.role === 'assistant') charsByKey.assistant += message.content.length;
    // History rebuild only replays tool calls from assistant messages.
    const calls = message.role === 'assistant' ? (message.toolCalls ?? []) : [];
    for (const call of calls) {
      charsByKey.toolCalls += call.tool.length + (JSON.stringify(call.args) ?? '').length;
      charsByKey.toolResults += toolResultHistoryText(call).length;
    }
  }
  const categoryDefs: Array<{ key: ContextUsageCategory['key']; label: string }> = [
    { key: 'user', label: 'User messages' },
    { key: 'assistant', label: 'Assistant messages' },
    { key: 'toolCalls', label: 'Tool calls' },
    { key: 'toolResults', label: 'Tool results' },
  ];
  const categories: ContextUsageCategory[] = categoryDefs.map((category) => ({
    ...category,
    chars: charsByKey[category.key],
    tokens: estimateCharsToTokens(charsByKey[category.key]),
  }));
  // Total is the sum of per-category estimates so breakdown rows always
  // add up exactly to the headline number.
  const estimatedTokens = categories.reduce((sum, category) => sum + category.tokens, 0);
  const estimatedChars = categories.reduce((sum, category) => sum + category.chars, 0);
  const historyBudgetTokens = estimateCharsToTokens(DEFAULT_MAX_HISTORY_CHARS);
  return {
    estimatedChars,
    estimatedTokens,
    categories,
    historyBudgetChars: DEFAULT_MAX_HISTORY_CHARS,
    historyBudgetTokens,
    history: shareFor(estimatedTokens, historyBudgetTokens),
    limitTokens,
    model: limitTokens !== null && limitTokens > 0 ? shareFor(estimatedTokens, limitTokens) : null,
  };
}
