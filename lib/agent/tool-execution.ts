import type { TodoItem, ToolName } from '../types';
import { truncate } from '../utils';
import type { AgentMessage } from './types';
import { DEFAULT_TOOL_TIMEOUT_MS, type RunDeps } from './run-types';
import type { ToolDefinition, ToolResult } from '../tools/types';
import { firePostToolUseHooks, firePreToolUseHooks } from './hooks';
import { evaluatePermission, specifierForTool } from './permissions';
import { safeEmit } from './history';
import {
  isCredentialPath,
  redactDeep,
  redactText,
  REDACTION_EXEMPT_TOOLS,
} from '../security/redact';

export interface ToolExecutionContext {
  deps: RunDeps;
  runId: string;
  messageId: string;
  toolMap: Map<string, ToolDefinition>;
  allowedTools: Set<string>;
  persist: boolean;
  todos: TodoItem[];
  setTodos: (next: TodoItem[]) => void;
  /** Captures workspace state before the first mutating tool of the turn. */
  captureSnapshot: () => void;
}

export interface ToolExecutionResult {
  aborted: boolean;
  /** True when the tool actually ran and should count toward run stats. */
  counted: boolean;
  /** Tool/user messages to append to the model history. */
  history: AgentMessage[];
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Runs one provider tool call end to end: lookup, permission gate, approval,
 * hooks, timeout, persistence and result emission. The loop owns the turn;
 * this function owns everything that happens to a single call.
 */
export async function executeToolCall(
  call: { id: string; name: string; arguments: string },
  ctx: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const { deps, persist } = ctx;
  const history: AgentMessage[] = [];
  const callId = call.id;
  const toolName = call.name as ToolName;
  const args = parseArgs(call.arguments);
  const tool = ctx.toolMap.get(toolName);
  const risk = tool ? (tool.evaluateRisk ? tool.evaluateRisk(args) : tool.risk) : 'execute';

  // Persistence updates target the row addToolCall actually wrote: a
  // provider-duplicate call id is suffixed there, and updating by the
  // provider id would overwrite the first call's row. Events and the
  // model-facing history keep the provider call id untouched.
  const persistId = persist
    ? deps.store!.addToolCall({
        sessionId: deps.sessionId,
        messageId: ctx.messageId,
        id: callId,
        tool: toolName,
        args,
      }).id
    : callId;
  safeEmit(deps.emit, {
    type: 'tool_call',
    callId,
    messageId: ctx.messageId,
    tool: toolName,
    args,
    risk,
  });

  if (!tool) {
    const output = `Tool error: unknown tool "${toolName}".`;
    if (persist) {
      deps.store!.updateToolCall(persistId, { status: 'error', result: output, durationMs: 0 });
    }
    safeEmit(deps.emit, {
      type: 'tool_result',
      callId,
      tool: toolName,
      status: 'error',
      output,
      durationMs: 0,
    });
    history.push({ role: 'tool', toolCallId: callId, name: toolName, content: output });
    return { aborted: false, counted: false, history };
  }

  const permission = evaluatePermission({
    tool: toolName,
    risk,
    mode: deps.permissionMode,
    allowedTools: ctx.allowedTools,
    specifier: specifierForTool(toolName, args, deps.workspace),
    rules: [...(deps.permissionRules ?? []), ...(deps.runScopedRules?.() ?? [])],
  });

  if (permission.decision === 'deny') {
    const output = `Permission denied: ${permission.reason}`;
    if (persist) {
      deps.store!.updateToolCall(persistId, { status: 'denied', result: output, durationMs: 0 });
    }
    safeEmit(deps.emit, {
      type: 'tool_result',
      callId,
      tool: toolName,
      status: 'denied',
      output,
      durationMs: 0,
    });
    history.push({ role: 'tool', toolCallId: callId, name: toolName, content: output });
    return { aborted: false, counted: false, history };
  }

  if (permission.decision === 'ask') {
    if (persist) {
      deps.store!.updateToolCall(persistId, { status: 'awaiting_approval' });
    }
    const reason = permission.reason;
    safeEmit(deps.emit, {
      type: 'approval_required',
      callId,
      tool: toolName,
      args,
      reason,
    });
    const approval = await deps.requestApproval(
      {
        callId,
        tool: toolName,
        args,
        reason,
        createdAt: new Date().toISOString(),
      },
      deps.signal,
    );
    safeEmit(deps.emit, { type: 'approval_resolved', callId, decision: approval.decision });
    if (approval.decision !== 'allow') {
      const comment = approval.comment?.trim();
      const output = comment
        ? `Permission denied by the user: ${comment}. Do not retry the same action without changing your approach or asking for clarification.`
        : 'Permission denied by the user. Do not retry the same action without changing your approach or asking for clarification.';
      if (persist) {
        deps.store!.updateToolCall(persistId, {
          status: 'denied',
          result: output,
          durationMs: 0,
        });
      }
      safeEmit(deps.emit, {
        type: 'tool_result',
        callId,
        tool: toolName,
        status: 'denied',
        output,
        durationMs: 0,
      });
      history.push({ role: 'tool', toolCallId: callId, name: toolName, content: output });
      return { aborted: false, counted: false, history };
    }
    if (persist) {
      deps.store!.updateToolCall(persistId, { status: 'running' });
    }
    if (approval.comment?.trim()) {
      // An approval note arrives alongside the result, like Claude Code.
      history.push({
        role: 'user',
        content: `[Note attached to your approval of ${toolName}] ${approval.comment.trim()}`,
      });
    }
  }

  // preToolUse hooks fire last: a call already denied by rules or the
  // user should not wake external systems, but a hook can still stop it.
  const hookPayload = { callId, tool: toolName, args };
  if (deps.hooks && deps.hooks.preToolUse.length > 0) {
    const verdict = await firePreToolUseHooks(deps.hooks.preToolUse, hookPayload, {
      signal: deps.signal,
      runId: ctx.runId,
      sessionId: deps.sessionId,
      fetchImpl: deps.hookFetch,
    });
    if (verdict.blocked) {
      const output = `Permission denied: ${verdict.reason}`;
      if (persist) {
        deps.store!.updateToolCall(persistId, {
          status: 'denied',
          result: output,
          durationMs: 0,
        });
      }
      safeEmit(deps.emit, {
        type: 'tool_result',
        callId,
        tool: toolName,
        status: 'denied',
        output,
        durationMs: 0,
      });
      history.push({ role: 'tool', toolCallId: callId, name: toolName, content: output });
      return { aborted: false, counted: false, history };
    }
  }

  if (toolName === 'ask_user' && persist) {
    deps.store!.updateToolCall(persistId, { status: 'waiting' });
  }

  // Anything that can mutate the workspace triggers a snapshot capture.
  if ((risk === 'write' || risk === 'execute') && persist) {
    ctx.captureSnapshot();
  }

  const toolStartedAt = performance.now();
  let aborted = false;
  let result: ToolResult;
  let resultStatus: 'success' | 'error' = 'success';
  let timeoutHandle: NodeJS.Timeout | undefined;
  // A timed-out tool must not keep running as a zombie: it gets its own
  // controller, aborted when the timeout wins the race (or the run aborts),
  // and killed outright once the race settles.
  // A getter resolves fresh per call so credentials added mid-run join the
  // redaction set without waiting for the next run.
  const resolvedSecrets =
    typeof deps.secrets === 'function' ? deps.secrets() : (deps.secrets ?? []);
  const toolController = new AbortController();
  const onOuterAbort = () => toolController.abort();
  deps.signal.addEventListener('abort', onOuterAbort, { once: true });
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        toolController.abort();
        reject(new Error('Tool timed out.'));
      }, deps.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS);
    });
    result = await Promise.race([
      tool.execute(args, {
        sessionId: deps.sessionId,
        callId,
        workspace: deps.workspace,
        dataDir: deps.dataDir,
        signal: toolController.signal,
        todos: ctx.todos,
        sandbox: deps.sandbox,
        agents: deps.agents,
        secrets: resolvedSecrets,
        store: deps.store,
        emit: deps.emit,
        setTodos: ctx.setTodos,
        askUser: (question, options) => deps.askUser(question, options, callId),
        runSubagent: deps.runSubagent,
      }),
      timeoutPromise,
    ]);
  } catch (error) {
    resultStatus = 'error';
    const message = error instanceof Error ? error.message : String(error ?? 'Unknown tool error');
    result = { output: `Tool error: ${message}` };
    if (deps.signal.aborted) {
      aborted = true;
    }
  } finally {
    clearTimeout(timeoutHandle);
    deps.signal.removeEventListener('abort', onOuterAbort);
    // Kill any work the tool left behind, timed out or not.
    toolController.abort();
  }
  const durationMs = Math.round(performance.now() - toolStartedAt);
  // Redact before anything downstream: the store, the transcript and the model
  // all receive this text. Explicit file reads are exempt because the user
  // asked to see exactly that content, unless the file is credential-shaped.
  // Credential files mask every assignment value: shape patterns alone miss
  // generic .env keys and credential-bearing URLs when those secrets were
  // never configured in Forge.
  const resultPath = (result.data as { path?: unknown } | undefined)?.path;
  const resultIsCredential = typeof resultPath === 'string' && isCredentialPath(resultPath);
  const redactionOptions = { secrets: resolvedSecrets, maskAllAssignments: resultIsCredential };
  const exempt = REDACTION_EXEMPT_TOOLS.has(toolName) && !resultIsCredential;
  const output = truncate(
    exempt ? result.output : redactText(result.output, redactionOptions),
    60_000,
  );
  const safeData =
    exempt || result.data === undefined ? result.data : redactDeep(result.data, redactionOptions);

  if (persist) {
    deps.store!.updateToolCall(persistId, {
      status: resultStatus,
      result: output,
      data: safeData ?? null,
      durationMs,
    });
  }
  safeEmit(deps.emit, {
    type: 'tool_result',
    callId,
    tool: toolName,
    status: resultStatus,
    output,
    data: safeData,
    durationMs,
  });
  if (toolName === 'ask_user') {
    safeEmit(deps.emit, {
      type: 'question_answered',
      callId,
      answer: result.output.replace(/^User answered:\s*/i, ''),
    });
  }
  history.push({
    role: 'tool',
    toolCallId: callId,
    name: toolName,
    content: output,
  });

  if (deps.hooks && deps.hooks.postToolUse.length > 0) {
    try {
      await firePostToolUseHooks(
        deps.hooks.postToolUse,
        { ...hookPayload, status: resultStatus, output, durationMs },
        {
          signal: deps.signal,
          runId: ctx.runId,
          sessionId: deps.sessionId,
          fetchImpl: deps.hookFetch,
        },
      );
    } catch {
      // Hooks never break the tool loop.
    }
  }

  return { aborted, counted: true, history };
}
