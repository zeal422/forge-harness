import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { MessageMeta, TodoItem, TokenUsage } from '../types';
import {
  compactHistory,
  createSummarizer,
  DEFAULT_MAX_HISTORY_CHARS,
  type Summarizer,
} from './compaction';
import type { AgentMessage, ProviderToolCall } from './types';
import { estimateCostUsd } from '../pricing';
import { captureSnapshotState, diffSnapshot, type SnapshotCapture } from './snapshots';
import { effectiveHooks, fireRunEndHooks } from './hooks';
import { collectGitInfo, collectProjectInstructions } from './prompts';
import { getToolsForRun, mergeTools, toProviderTools, toolIndexForPrompt } from '../tools/registry';
import { historyFromMessages, safeEmit } from './history';
import {
  buildPromptMessage,
  collectTurnInputs,
  refreshSystemSlot,
  systemContent,
  type PromptContext,
} from './run-setup';
import { executeToolCall } from './tool-execution';
import { redactDeep, redactIncompleteCredentialTail, redactText } from '../security/redact';
import { redactArgumentsString, resolveRunSecrets } from './loop-redaction';
import type { RunDeps, RunResult } from './run-types';
import type { HarnessStore } from '../db';

export type { RunDeps, RunResult } from './run-types';
export { historyFromMessages } from './history';

function zeroUsage(): TokenUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

function addUsage(total: TokenUsage, usage: TokenUsage | undefined): void {
  if (!usage) return;
  total.promptTokens += usage.promptTokens;
  total.completionTokens += usage.completionTokens;
  total.totalTokens = total.promptTokens + total.completionTokens;
}

function requireStore(deps: RunDeps): HarnessStore {
  if (!deps.store) throw new Error('persist requires store');
  return deps.store;
}

export async function runAgentLoop(deps: RunDeps): Promise<RunResult> {
  const runId = deps.runId ?? randomUUID();
  const persist = deps.persist ?? !!deps.store;
  const maxTurns = deps.maxTurns ?? (deps.isSubagent ? 8 : 40);
  const startedAt = performance.now();
  const usage = zeroUsage();
  const allowedTools = deps.allowedTools ?? new Set<string>();
  let toolCallCount = 0;
  let turns = 0;
  let costUsd = 0;
  let status: RunResult['status'] = 'completed';
  let failureMessage: string | undefined;
  let promptPersisted = false;
  let finalText = '';
  const observedSecrets = new Set<string>();
  const forcedSecrets = () => resolveRunSecrets(deps, true, observedSecrets);
  let currentMessageId: string | null = null;
  let todos: TodoItem[] = [];

  const staticTools = getToolsForRun({ subagent: deps.isSubagent });
  let tools = mergeTools(staticTools, deps.dynamicTools ?? []);
  // A custom agent sees only the tools it names (MCP tools included when named).
  if (deps.toolFilter) {
    const filter = deps.toolFilter;
    tools = tools.filter((tool) => filter.has(tool.name));
  }
  const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
  const providerTools = toProviderTools(tools);
  const toolIndex = toolIndexForPrompt(tools);
  // A swapped workspace fails here before git or instruction reads below.
  deps.assertWorkspace?.();
  const gitInfo = collectGitInfo(deps.workspace);
  const instructions =
    deps.instructions !== undefined
      ? deps.instructions
      : collectProjectInstructions(deps.workspace);
  // Only the direct fallback reports its own collection problems; a supplied snapshot was already reported by the runner.
  if (deps.instructions === undefined && instructions?.errors?.length)
    safeEmit(deps.emit, { type: 'config_warning', messages: instructions.errors.slice(0, 10) });
  const summarizer: Summarizer =
    deps.summarizer ?? createSummarizer(deps.llm, deps.smallModel ?? deps.model);

  let history: AgentMessage[] = [];
  const promptContext: PromptContext = {
    deps,
    toolIndex,
    git: gitInfo,
    instructions,
    todos,
  };

  history = [
    { role: 'system', content: systemContent(promptContext) },
    ...history,
    buildPromptMessage(promptContext),
  ];
  refreshSystemSlot(history, promptContext);

  try {
    if (persist) requireStore(deps);
    // An early abort must not persist an orphan prompt or emit run_started.
    if (persist && deps.store && !deps.signal.aborted) {
      const session = deps.store.getSession(deps.sessionId);
      if (!session) throw new Error(`Session not found: ${deps.sessionId}`);
      todos = session.todos;
      history = historyFromMessages(session.messages, forcedSecrets());
      const promptMeta: MessageMeta = deps.promptImages?.length
        ? {
            images: deps.promptImages.map((image) => ({
              mediaType: image.mediaType,
              data: image.data,
            })),
          }
        : {};
      deps.store.appendMessage(deps.sessionId, 'user', deps.prompt, promptMeta);
      promptPersisted = true;
      // Persisted after the snapshot above; add explicitly for the model.
      history.push(buildPromptMessage(promptContext));
      deps.store.updateSession(deps.sessionId, { status: 'running' });
    }
    if (!deps.signal.aborted) {
      safeEmit(deps.emit, {
        type: 'run_started',
        runId,
        sessionId: deps.sessionId,
        model: deps.model,
        permissionMode: deps.permissionMode,
      });
    }

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      if (deps.signal.aborted) {
        status = 'aborted';
        break;
      }
      turns = turn;
      // Clear the placeholder id before anything can throw, so a later
      // failure cannot stamp its error onto an earlier completed message.
      currentMessageId = null;
      promptContext.todos = todos;
      refreshSystemSlot(history, promptContext);

      // Deliver steering/background inputs before compaction.
      const injected = await collectTurnInputs(deps, persist);
      history.push(...injected);

      const maxHistoryChars = deps.maxHistoryChars ?? DEFAULT_MAX_HISTORY_CHARS;
      const compacted = await compactHistory(history, {
        maxChars: maxHistoryChars,
        keepRecent: 12,
        summarizer,
        signal: deps.signal,
      });
      if (compacted.status === 'over-budget') {
        // Content-free on purpose: budgets and counts only, never history.
        throw new Error(
          `History is still over the ${maxHistoryChars}-character budget after compaction (${compacted.charsAfter} chars in history; ${compacted.reason}; dropped ${compacted.droppedMessages} messages, trimmed ${compacted.trimmedMessages}). Start a new session to continue; a shorter prompt sent here will not shrink the history already stored in this session.`,
        );
      }
      if (compacted.status === 'compacted' || compacted.status === 'trimmed') {
        history = compacted.messages;
        safeEmit(deps.emit, {
          type: 'compaction',
          droppedMessages: compacted.droppedMessages,
          summary: redactIncompleteCredentialTail(
            redactText(compacted.summary, { secrets: forcedSecrets() }).slice(0, 4000),
            forcedSecrets(),
          ),
        });
      }

      const turnStartedAt = performance.now();
      const messageId = persist
        ? requireStore(deps).appendMessage(deps.sessionId, 'assistant', '', { model: deps.model })
            .id
        : randomUUID();
      currentMessageId = messageId;
      safeEmit(deps.emit, { type: 'turn_started', turn, maxTurns });
      safeEmit(deps.emit, { type: 'assistant_start', messageId, turn });

      let text = '';
      let turnUsage: TokenUsage | undefined;
      const toolCalls: ProviderToolCall[] = [];

      try {
        for await (const chunk of deps.llm.stream({
          model: deps.model,
          messages: history,
          tools: providerTools,
          signal: deps.signal,
        })) {
          if (chunk.type === 'text') {
            // Buffered to turn end: per-chunk redaction misses split secrets.
            text += chunk.delta;
          } else if (chunk.type === 'tool_call') {
            toolCalls.push(chunk.call);
          } else if (chunk.type === 'usage') {
            turnUsage = chunk.usage;
          }
        }
      } catch (error) {
        if (deps.signal.aborted) {
          status = 'aborted';
          const abortSecrets = resolveRunSecrets(
            deps,
            toolCalls.length > 0 || text.length > 0,
            observedSecrets,
          );
          const redactedPartial = redactIncompleteCredentialTail(
            redactText(text, { secrets: abortSecrets }),
            abortSecrets,
          );
          if (redactedPartial) {
            safeEmit(deps.emit, { type: 'text_delta', messageId, delta: redactedPartial });
          }
          if (persist) {
            requireStore(deps).updateMessage(messageId, {
              content: redactedPartial,
              meta: {
                model: deps.model,
                durationMs: Math.round(performance.now() - turnStartedAt),
              },
            });
          }
          break;
        }
        throw error;
      }

      const turnDuration = Math.round(performance.now() - turnStartedAt);
      addUsage(usage, turnUsage);
      if (turnUsage) {
        costUsd += estimateCostUsd(deps.providerId ?? '', deps.model, turnUsage);
        safeEmit(deps.emit, { type: 'usage', usage: turnUsage, cumulative: usage });
      }
      const normalizedCalls = toolCalls.map((call, index) => ({
        id: call.id || `call_${runId}_${index}`,
        name: call.name,
        arguments: call.arguments,
      }));
      // Outward copies (delta, persisted, assistant_end, finalText) are
      // redacted; history keeps the original. Force refresh only when this
      // turn carries arguments or text; empty turns keep the cached path.
      const needsFreshSecrets = normalizedCalls.length > 0 || text.length > 0;
      const runSecrets = resolveRunSecrets(deps, needsFreshSecrets, observedSecrets);
      const redactedText = redactIncompleteCredentialTail(
        redactText(text, { secrets: runSecrets }),
        runSecrets,
      );
      if (redactedText) {
        safeEmit(deps.emit, { type: 'text_delta', messageId, delta: redactedText });
      }
      if (persist) {
        requireStore(deps).updateMessage(messageId, {
          content: redactedText,
          meta: {
            model: deps.model,
            durationMs: turnDuration,
            usage: turnUsage,
          },
        });
      }
      safeEmit(deps.emit, {
        type: 'assistant_end',
        messageId,
        content: redactedText,
        toolCalls: normalizedCalls.map((call) => ({
          ...call,
          arguments: redactArgumentsString(call.arguments, runSecrets),
        })),
        usage: turnUsage,
      });

      history.push({
        role: 'assistant',
        content: text,
        ...(normalizedCalls.length > 0 ? { toolCalls: normalizedCalls } : {}),
      });

      if (normalizedCalls.length === 0) {
        // Steering queued during this final turn delivers as the next turn
        // instead of vanishing; the destructive drain ends this loop.
        const injected = await collectTurnInputs(deps, persist);
        if (injected.length > 0) {
          history.push(...injected);
          continue;
        }
        finalText = redactedText;
        status = 'completed';
        break;
      }

      let aborted = false;
      // Snapshot captured before this message's first mutation; flushed after.
      let turnCapture: SnapshotCapture | null = null;

      for (const call of normalizedCalls) {
        if (deps.signal.aborted) {
          aborted = true;
          break;
        }
        const result = await executeToolCall(call, {
          deps,
          runId,
          messageId,
          toolMap,
          allowedTools,
          persist,
          todos,
          setTodos: (next) => {
            todos = next;
            const redactedTodos = redactDeep(next, { secrets: forcedSecrets() });
            if (persist) deps.store?.setTodos(deps.sessionId, redactedTodos);
            safeEmit(deps.emit, { type: 'todo_update', todos: redactedTodos });
          },
          captureSnapshot: () => {
            if (!turnCapture) turnCapture = captureSnapshotState(deps.workspace);
          },
        });
        history.push(...result.history);
        if (result.counted) toolCallCount += 1;
        if (result.aborted) aborted = true;
        if (aborted) break;
      }

      // Flush the turn's snapshot: anything the tools changed gets one row.
      if (turnCapture) {
        try {
          const diff = diffSnapshot(turnCapture, deps.workspace);
          if (diff.changed.length > 0 && persist && deps.store) {
            deps.store.addSnapshot({
              sessionId: deps.sessionId,
              messageId,
              files: diff.changed.slice(0, 400),
              workspacePath: deps.workspace,
            });
          }
        } catch {
          // Snapshots are best-effort; undo simply won't cover this turn.
        }
        turnCapture = null;
      }

      if (aborted || deps.signal.aborted) {
        status = 'aborted';
        break;
      }
    }

    if (status === 'completed' && !finalText) {
      status = turns >= maxTurns ? 'max_turns' : 'completed';
    }
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = redactText(rawMessage, { secrets: forcedSecrets() });
    if (deps.signal.aborted) {
      status = 'aborted';
    } else {
      status = 'error';
      failureMessage = message;
      safeEmit(deps.emit, { type: 'error', message, fatal: true });
      if (persist && currentMessageId) {
        const existing = deps.store?.getSession(deps.sessionId);
        const messageRow = existing?.messages.find((item) => item.id === currentMessageId);
        deps.store?.updateMessage(currentMessageId, {
          content: messageRow?.content ?? '',
          meta: { ...(messageRow?.meta ?? {}), error: message },
        });
      } else if (persist && promptPersisted) {
        // Pre-placeholder failure: persist an empty row carrying the error for reloads.
        try {
          deps.store?.appendMessage(deps.sessionId, 'assistant', '', {
            model: deps.model,
            error: message,
          });
        } catch {
          // The fatal event above already reached any live client.
        }
      }
    }
  } finally {
    const durationMs = Math.round(performance.now() - startedAt);
    const runEndHooks = effectiveHooks(deps.hooks, deps.permissionMode);
    if (runEndHooks && runEndHooks.runEnd.length > 0) {
      try {
        // A swap during final work must not fire hooks into the replacement.
        deps.assertWorkspace?.();
        await fireRunEndHooks(
          runEndHooks.runEnd,
          {
            status,
            stats: { usage, toolCalls: toolCallCount, turns, durationMs, costUsd },
          },
          { signal: deps.signal, runId, sessionId: deps.sessionId, fetchImpl: deps.hookFetch },
        );
      } catch {
        // Hooks never affect run completion.
      }
    }
    if (persist) {
      try {
        deps.store?.mergeStats(deps.sessionId, {
          providerId: deps.providerId,
          model: deps.model,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          totalTokens: usage.totalTokens,
          toolCalls: toolCallCount,
          turns,
          durationMs,
          costUsd,
        });
        deps.store?.updateSession(deps.sessionId, {
          status: status === 'error' ? 'error' : 'idle',
        });
      } catch {
        // Reporting the run result matters more than persisting final stats.
      }
    }
    if (deps.emitRunCompleted !== false) {
      safeEmit(deps.emit, {
        type: 'run_completed',
        status,
        ...(failureMessage ? { error: failureMessage } : {}),
        stats: { usage, toolCalls: toolCallCount, turns, durationMs, costUsd },
      });
    }
  }

  return {
    runId,
    status,
    ...(failureMessage ? { error: failureMessage } : {}),
    finalText,
    usage,
    toolCalls: toolCallCount,
    turns,
    durationMs: Math.round(performance.now() - startedAt),
    costUsd,
  };
}
