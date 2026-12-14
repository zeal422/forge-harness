import { loadForgeConfig } from '../config';
import { getStore, type HarnessStore } from '../db';
import { getWorkspacePath } from '../workspace';
import { getRunRegistry } from './run-registry';
import { compactHistory, createSummarizer, findCut, historyChars } from './compaction';
import { historyFromMessages } from './loop';
import type { LLMClient } from './types';
import { createLLMClientFor } from '../providers/llm-factory';

export interface SessionCompactResult {
  ok: boolean;
  reason: 'compacted' | 'running' | 'missing-session' | 'nothing-to-drop' | 'error';
  droppedMessages: number;
  droppedToolCalls: number;
  charsBefore: number;
  charsAfter: number;
  summary: string | null;
  error?: string;
}

const KEEP_RECENT = 12;

function summaryMessageContent(summary: string): string {
  return `<context-summary>\n${summary.trim()}\n</context-summary>\n\n(Earlier messages were compacted into this summary. Continue the task from here.)`;
}

/**
 * On-demand compaction that persists: summarizes the older half of the
 * session's stored history, replaces it in SQLite, and reports the savings.
 * The next run rebuilds its context from the compacted store, so the summary
 * is paid for once instead of being re-derived on every run. Requires an
 * idle session; concurrent runs are rejected up front.
 */
export async function compactSessionHistory(options: {
  sessionId: string;
  /** Test seams: isolated store, LLM factory and workspace directory. */
  store?: HarnessStore;
  llmFactory?: (providerId: string) => Promise<LLMClient>;
  workspace?: string;
}): Promise<SessionCompactResult> {
  const store = options.store ?? getStore();
  const sessionId = options.sessionId;

  if (getRunRegistry().isRunning(sessionId)) {
    return {
      ok: false,
      reason: 'running',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore: 0,
      charsAfter: 0,
      summary: null,
    };
  }

  const session = store.getSession(sessionId);
  if (!session) {
    return {
      ok: false,
      reason: 'missing-session',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore: 0,
      charsAfter: 0,
      summary: null,
    };
  }

  const history = historyFromMessages(session.messages);
  const charsBefore = historyChars(history);

  // Nothing droppable needs no provider call: answer before resolving
  // credentials so an empty or short session gets a graceful no-op even
  // when no provider is configured.
  if (findCut(history, KEEP_RECENT) <= 1) {
    return {
      ok: false,
      reason: 'nothing-to-drop',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore,
      charsAfter: charsBefore,
      summary: null,
    };
  }

  let llm: LLMClient;
  try {
    llm = options.llmFactory
      ? await options.llmFactory(session.providerId)
      : await createLLMClientFor(store, session.providerId);
  } catch (error) {
    return {
      ok: false,
      reason: 'error',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore,
      charsAfter: charsBefore,
      summary: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const workspace = options.workspace ?? getWorkspacePath(sessionId);
  const { config: forgeConfig } = loadForgeConfig(workspace);
  const summarizer = createSummarizer(llm, forgeConfig.smallModel ?? session.model);

  const result = await compactHistory(history, {
    force: true,
    keepRecent: KEEP_RECENT,
    summarizer,
  });
  const charsAfter = historyChars(result.messages);

  if (result.droppedMessages === 0) {
    return {
      ok: false,
      reason: 'nothing-to-drop',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore,
      charsAfter,
      summary: null,
    };
  }

  const persisted = store.compactSession(sessionId, {
    keep: KEEP_RECENT,
    summary: summaryMessageContent(result.summary ?? 'Older context omitted.'),
  });

  return {
    ok: true,
    reason: 'compacted',
    droppedMessages: persisted.droppedMessages,
    droppedToolCalls: persisted.droppedToolCalls,
    charsBefore,
    charsAfter,
    summary: result.summary,
  };
}
