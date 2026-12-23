import { loadForgeConfig } from '../config';
import { getStore, type HarnessStore } from '../db';
import { resolveWorkspaceForSession } from '../session-workspace';
import { getRunRegistry } from './run-registry';
import {
  contextSummaryContent,
  createSummarizer,
  DEFAULT_MAX_HISTORY_CHARS,
  historyChars,
} from './compaction';
import { historyFromMessages } from './loop';
import { collectGuardedSecrets } from './run-secrets';
import { redactIncompleteCredentialTail, redactText } from '../security/redact';
import type { LLMClient } from './types';
import { createLLMClientFor } from '../providers/llm-factory';

export interface SessionCompactResult {
  ok: boolean;
  reason: 'compacted' | 'running' | 'missing-session' | 'nothing-to-drop' | 'changed' | 'error';
  droppedMessages: number;
  droppedToolCalls: number;
  charsBefore: number;
  /** Persisted-history size, or null when no session history is available. */
  charsAfter: number | null;
  /** Whether `charsAfter` exceeds `maxChars`; null mirrors `charsAfter`. */
  overBudget: boolean | null;
  maxChars: number;
  summary: string | null;
  /** Provenance of the persisted summary; null when none persists. */
  summarySource: 'model' | 'fallback' | null;
  error?: string;
}

const KEEP_RECENT = 12;

/**
 * On-demand compaction that persists: summarizes the older half of the
 * session's stored history, replaces it in SQLite, and reports the savings.
 * The next run rebuilds its context from the compacted store, so the summary
 * is paid for once instead of being re-derived on every run. Requires an
 * idle session; concurrent runs are rejected up front.
 *
 * `ok` means the operation applied, not that the result fits the budget:
 * `overBudget` reports the budget state separately, because a persisted
 * reduction can still leave history over budget. Counts here measure
 * persisted rows only (no live system prompt), so an under-budget manual
 * result does not guarantee the next automatic run fits.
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
      charsAfter: null,
      overBudget: null,
      maxChars: DEFAULT_MAX_HISTORY_CHARS,
      summary: null,
      summarySource: null,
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
      charsAfter: null,
      overBudget: null,
      maxChars: DEFAULT_MAX_HISTORY_CHARS,
      summary: null,
      summarySource: null,
    };
  }

  const history = historyFromMessages(session.messages);
  const charsBefore = historyChars(history);
  // Refusal branches after an await must measure the session as it stands
  // now, not the pre-await snapshot: a run may have appended (or the
  // session may have been deleted) while credentials or summarization
  // were in flight.
  const refreshedCounts = (): { charsAfter: number | null; overBudget: boolean | null } => {
    const current = store.getSession(sessionId);
    const charsAfter = current ? historyChars(historyFromMessages(current.messages)) : null;
    return {
      charsAfter,
      overBudget: charsAfter === null ? null : charsAfter > DEFAULT_MAX_HISTORY_CHARS,
    };
  };
  // One boundary in raw-message space drives both the summary window
  // and the persisted drop. Expanded history (one synthetic tool entry
  // per tool call) chooses different cut points and would summarize
  // rows the persist step keeps, or drop rows never summarized.
  const cutIndex = Math.max(1, session.messages.length - KEEP_RECENT);

  // Nothing droppable needs no provider call: answer before resolving
  // credentials so an empty or short session gets a graceful no-op even
  // when no provider is configured.
  if (cutIndex <= 1) {
    return {
      ok: false,
      reason: 'nothing-to-drop',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore,
      charsAfter: charsBefore,
      overBudget: charsBefore > DEFAULT_MAX_HISTORY_CHARS,
      maxChars: DEFAULT_MAX_HISTORY_CHARS,
      summary: null,
      summarySource: null,
    };
  }

  const droppedRaw = session.messages.slice(1, cutIndex);
  const droppedHistory = historyFromMessages(droppedRaw);
  // The summary wrapper alone costs at least this many characters, so a
  // droppable window no larger than the empty wrapper can never shrink
  // the history. Refuse before resolving credentials or calling a model.
  if (historyChars(droppedHistory) <= contextSummaryContent('').length) {
    return {
      ok: false,
      reason: 'nothing-to-drop',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore,
      charsAfter: charsBefore,
      overBudget: charsBefore > DEFAULT_MAX_HISTORY_CHARS,
      maxChars: DEFAULT_MAX_HISTORY_CHARS,
      summary: null,
      summarySource: null,
    };
  }

  // Seed retained secrets before provider creation can wait (OAuth refresh):
  // a credential rotated away during creation must still mask attempt errors.
  collectGuardedSecrets(store);

  let llm: LLMClient;
  try {
    llm = options.llmFactory
      ? await options.llmFactory(session.providerId)
      : await createLLMClientFor(store, session.providerId);
  } catch (error) {
    const refreshed = refreshedCounts();
    return {
      ok: false,
      reason: 'error',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore,
      charsAfter: refreshed.charsAfter,
      overBudget: refreshed.overBudget,
      maxChars: DEFAULT_MAX_HISTORY_CHARS,
      summary: null,
      summarySource: null,
      error: redactText(error instanceof Error ? error.message : String(error), {
        secrets: collectGuardedSecrets(store),
      }),
    };
  }

  let workspace: string;
  let forgeConfig: ReturnType<typeof loadForgeConfig>['config'];
  try {
    workspace = options.workspace ?? resolveWorkspaceForSession(store, session);
    forgeConfig = loadForgeConfig(workspace).config;
  } catch (error) {
    const refreshed = refreshedCounts();
    return {
      ok: false,
      reason: 'error',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore,
      charsAfter: refreshed.charsAfter,
      overBudget: refreshed.overBudget,
      maxChars: DEFAULT_MAX_HISTORY_CHARS,
      summary: null,
      summarySource: null,
      error: redactText(error instanceof Error ? error.message : String(error), {
        secrets: collectGuardedSecrets(store),
      }),
    };
  }
  const summarizer = createSummarizer(llm, forgeConfig.smallModel ?? session.model);

  let summaryText = '';
  let summarySource: SessionCompactResult['summarySource'] = null;
  try {
    // Only the summarizer input is redacted; `droppedHistory` above stays
    // raw so every size decision keeps one stored-row basis. Every content
    // redacts here because the summarizer transcript renders contents
    // verbatim to the provider, including ordinary user and assistant text.
    const summarizerSecrets = collectGuardedSecrets(store);
    const summarizerHistory = historyFromMessages(droppedRaw, summarizerSecrets).map((message) => ({
      ...message,
      content: redactText(message.content, { secrets: summarizerSecrets }),
    }));
    const rawSummary = (await summarizer(summarizerHistory)).trim();
    // Redact before the 8,000 slice: slicing first would persist a
    // fragment of any secret crossing the cap that redaction can no
    // longer match.
    // Tail guard after the slice: a secret fragment cut at the cap must
    // not persist as a partial credential (see loop compaction event).
    summaryText = redactIncompleteCredentialTail(
      redactText(rawSummary, { secrets: collectGuardedSecrets(store) }).slice(0, 8_000),
      collectGuardedSecrets(store),
    );
  } catch {
    summaryText = '';
  }
  if (summaryText) {
    summarySource = 'model';
  } else {
    summaryText = `Older context omitted (${droppedRaw.length} messages, ~${Math.round(
      droppedHistory.reduce((sum, message) => sum + message.content.length, 0) / 1000,
    )}k chars). Ask the user if earlier details are needed.`;
    summarySource = 'fallback';
  }

  // A verbose summary can exceed the dropped window; persisting it would
  // grow the history and report negative savings. Measure the exact rows
  // the write would keep before applying it.
  const projectedChars = historyChars(
    historyFromMessages([
      session.messages[0]!,
      {
        ...session.messages[0]!,
        role: 'user',
        content: contextSummaryContent(summaryText),
        meta: {},
        toolCalls: [],
      },
      ...session.messages.slice(cutIndex),
    ]),
  );
  if (projectedChars >= charsBefore) {
    const refreshed = refreshedCounts();
    return {
      ok: false,
      reason: 'nothing-to-drop',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore,
      charsAfter: refreshed.charsAfter,
      overBudget: refreshed.overBudget,
      maxChars: DEFAULT_MAX_HISTORY_CHARS,
      summary: null,
      summarySource: null,
    };
  }

  const persisted = store.compactSession(sessionId, {
    keep: KEEP_RECENT,
    cutIndex,
    expectedTailId: session.messages[cutIndex]?.id ?? null,
    summary: contextSummaryContent(summaryText),
  });

  if (!persisted.compacted) {
    // The write transaction refused: a run claimed the session during
    // summarization, the session vanished, or nothing remained droppable.
    // Report that honestly with zero savings instead of the hypothetical
    // summarized history.
    const current = store.getSession(sessionId);
    // Refreshed counts come from the session as it stands now, not the
    // pre-summarization snapshot, so stale refusals report honest sizes.
    const refreshedCharsAfter = current
      ? historyChars(historyFromMessages(current.messages))
      : null;
    return {
      ok: false,
      reason: !current
        ? 'missing-session'
        : persisted.stale
          ? 'changed'
          : current.status === 'running'
            ? 'running'
            : 'nothing-to-drop',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore,
      charsAfter: refreshedCharsAfter,
      overBudget:
        refreshedCharsAfter === null ? null : refreshedCharsAfter > DEFAULT_MAX_HISTORY_CHARS,
      maxChars: DEFAULT_MAX_HISTORY_CHARS,
      summary: null,
      summarySource: null,
    };
  }

  // Savings are measured on what was actually persisted, not on the
  // hypothetical summarized history.
  const charsAfter = historyChars(historyFromMessages(store.getSession(sessionId)?.messages ?? []));

  return {
    ok: true,
    reason: 'compacted',
    droppedMessages: persisted.droppedMessages,
    droppedToolCalls: persisted.droppedToolCalls,
    charsBefore,
    charsAfter,
    overBudget: charsAfter > DEFAULT_MAX_HISTORY_CHARS,
    maxChars: DEFAULT_MAX_HISTORY_CHARS,
    summary: summaryText,
    summarySource,
  };
}
