import { randomUUID } from 'node:crypto';
import type { TodoItem, ToolName } from '../types';
import { truncate } from '../utils';
import type { AgentMessage } from './types';
import { DEFAULT_TOOL_TIMEOUT_MS, type RunDeps } from './run-types';
import type { ToolDefinition, ToolResult } from '../tools/types';
import { effectiveHooks, firePostToolUseHooks, firePreToolUseHooks } from './hooks';
import { evaluatePermission, specifierForTool } from './permissions';
import {
  hasCredentialPathArg,
  hasCredentialPathData,
  maskUrlPasswordsDeep,
  redactToolArgs,
} from './run-secrets';
import { safeEmit } from './history';
import {
  maskUrlPasswords,
  redactDeep,
  redactText,
  REDACTION_EXEMPT_TOOLS,
} from '../security/redact';
import { createToolCallSecretState } from './tool-execution-secrets';
import { rejectToolCall } from './tool-lifecycle';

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
  const secretState = createToolCallSecretState(deps.secrets, args);
  const safeArgs = secretState.safeArgs;
  const resolvedSecrets = () => secretState.getSecrets();
  const refreshSecrets = () => secretState.refreshSecrets();
  const refreshSafeArgs = () => secretState.refreshSafeArgs();
  // Unknown provider names are untrusted text; registry names pass through.
  const outwardToolName = tool
    ? toolName
    : (redactText(toolName, { secrets: resolvedSecrets() }) as ToolName);
  const persistId = persist
    ? deps.store!.addToolCall({
        sessionId: deps.sessionId,
        messageId: ctx.messageId,
        id: callId,
        tool: outwardToolName,
        args: safeArgs,
      }).id
    : callId;
  // Durable instance id: the persisted row id, or a minted UUID when not
  // persisted. Provider callId stays separate on events/history.
  const toolCallInstanceId = persist ? persistId : randomUUID();
  let askedInteractionId: string | undefined;
  // Re-redacted args computed after a wait are written back here so a
  // credential added while waiting cannot survive in the stored row.
  const persistSafeArgs = (): void => {
    if (persist) deps.store!.updateToolCall(persistId, { args: safeArgs });
  };
  // Held until after the pre-tool hook wait so late credentials mask it.
  let approvalNote: string | null = null;
  let approvalNoteEntry: AgentMessage | null = null;
  const pushApprovalNote = (): void => {
    if (!approvalNote) return;
    approvalNoteEntry = {
      role: 'user',
      content: redactText(approvalNote, { secrets: resolvedSecrets() }),
    };
    history.push(approvalNoteEntry);
  };
  // Rewrite the pushed entry with the final set after execution.
  const reRedactApprovalNote = (): void => {
    if (approvalNoteEntry && approvalNote) {
      approvalNoteEntry.content = redactText(approvalNote, { secrets: resolvedSecrets() });
    }
  };
  safeEmit(deps.emit, {
    type: 'tool_call',
    callId,
    toolCallInstanceId,
    messageId: ctx.messageId,
    tool: outwardToolName,
    args: safeArgs,
    risk,
  });
  if (!tool) {
    const output = `Tool error: unknown tool "${toolName}".`;
    history.push(
      rejectToolCall(
        deps,
        persist,
        persistId,
        callId,
        toolCallInstanceId,
        outwardToolName,
        'error',
        output,
        refreshSecrets,
      ),
    );
    return { aborted: false, counted: false, history };
  }
  // A workspace swapped since run start rejects before rules or prompts.
  deps.assertWorkspace?.();
  const permission = evaluatePermission({
    tool: toolName,
    risk,
    mode: deps.permissionMode,
    allowedTools: ctx.allowedTools,
    specifier: specifierForTool(toolName, args, deps.workspace),
    rules: [...(deps.permissionRules ?? []), ...(deps.runScopedRules?.() ?? [])],
  });
  if (permission.decision === 'deny') {
    const output = redactText(`Permission denied: ${permission.reason}`, {
      secrets: resolvedSecrets(),
    });
    history.push(
      rejectToolCall(
        deps,
        persist,
        persistId,
        callId,
        toolCallInstanceId,
        toolName,
        'denied',
        output,
        refreshSecrets,
      ),
    );
    return { aborted: false, counted: false, history };
  }
  if (permission.decision === 'ask') {
    if (persist) {
      deps.store!.updateToolCall(persistId, { status: 'awaiting_approval' });
    }
    const reason = redactText(permission.reason, { secrets: resolvedSecrets() });
    const interactionId = randomUUID();
    // Register synchronously first: a client POST racing the event must
    // always find the pending entry. No await between register and emit.
    const approvalPromise = deps.requestApproval(
      {
        callId,
        interactionId,
        toolCallInstanceId,
        tool: toolName,
        args: safeArgs,
        reason,
        createdAt: new Date().toISOString(),
        // Server-only originals so an "always allow" rule proposes from the
        // real command, not the redacted copy clients see. The registry
        // strips this from every client serialization.
        ruleArgs: args,
      },
      deps.signal,
    );
    safeEmit(deps.emit, {
      type: 'approval_required',
      callId,
      interactionId,
      toolCallInstanceId,
      tool: toolName,
      args: safeArgs,
      reason,
    });
    const approval = await approvalPromise;
    // The approval wait may have spanned a credential change: refresh
    // before the denial output below and before hook payloads are built.
    refreshSecrets();
    safeEmit(deps.emit, {
      type: 'approval_resolved',
      callId,
      interactionId,
      toolCallInstanceId,
      decision: approval.decision,
    });
    if (approval.decision !== 'allow') {
      const comment = approval.comment?.trim();
      const output = redactText(
        comment
          ? `Permission denied by the user: ${comment}. Do not retry the same action without changing your approach or asking for clarification.`
          : 'Permission denied by the user. Do not retry the same action without changing your approach or asking for clarification.',
        { secrets: resolvedSecrets() },
      );
      refreshSafeArgs();
      history.push(
        rejectToolCall(
          deps,
          persist,
          persistId,
          callId,
          toolCallInstanceId,
          toolName,
          'denied',
          output,
          refreshSecrets,
          safeArgs,
        ),
      );
      return { aborted: false, counted: false, history };
    }
    refreshSafeArgs();
    if (persist) {
      deps.store!.updateToolCall(persistId, { status: 'running', args: safeArgs });
    }
    if (approval.comment?.trim()) {
      approvalNote = `[Note attached to your approval of ${toolName}] ${approval.comment.trim()}`;
    }
  }
  // Approval wait is a swap window: recheck before any hook request fires.
  deps.assertWorkspace?.();
  // preToolUse hooks fire last: denied calls must not wake external systems.
  const hookPayload = { callId, tool: toolName, args: safeArgs };
  const hooks = effectiveHooks(deps.hooks, deps.permissionMode);
  if (hooks && hooks.preToolUse.length > 0) {
    const verdict = await firePreToolUseHooks(hooks.preToolUse, hookPayload, {
      signal: deps.signal,
      runId: ctx.runId,
      sessionId: deps.sessionId,
      fetchImpl: deps.hookFetch,
    });
    // Same refresh after the hook wait, before the denial reason below.
    refreshSecrets();
    refreshSafeArgs();
    persistSafeArgs();
    if (verdict.blocked) {
      const output = redactText(`Permission denied: ${verdict.reason}`, {
        secrets: resolvedSecrets(),
      });
      const entry = rejectToolCall(
        deps,
        persist,
        persistId,
        callId,
        toolCallInstanceId,
        toolName,
        'denied',
        output,
        refreshSecrets,
      );
      pushApprovalNote();
      history.push(entry);
      return { aborted: false, counted: false, history };
    }
  }
  pushApprovalNote();
  if (toolName === 'ask_user' && persist) {
    deps.store!.updateToolCall(persistId, { status: 'waiting' });
  }
  // Approval and hook waits are swap windows: recheck before snapshot/execution.
  deps.assertWorkspace?.();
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
        toolCallInstanceId,
        workspace: deps.workspace,
        dataDir: deps.dataDir,
        assertWorkspace: deps.assertWorkspace,
        signal: toolController.signal,
        todos: ctx.todos,
        sandbox: deps.sandbox,
        agents: deps.agents,
        skills: deps.skills,
        secrets: () => refreshSecrets(), // live: bash resolves at redaction time
        store: deps.store,
        emit: deps.emit,
        setTodos: ctx.setTodos,
        askUser: (question, options, optionIds, displayOptions, interactionId, askedInstanceId) => {
          askedInteractionId = interactionId;
          return deps.askUser(
            question,
            options,
            callId,
            optionIds,
            displayOptions,
            interactionId,
            askedInstanceId ?? toolCallInstanceId,
          );
        },
        runSubagent: deps.runSubagent,
      }),
      timeoutPromise,
    ]);
    // Success-path recheck: a swap during tool work rejects before the
    // result is persisted, emitted, or offered to postToolUse hooks.
    deps.assertWorkspace?.();
  } catch (error) {
    // A swap during the tool's async work is fatal, not a recoverable tool error.
    deps.assertWorkspace?.();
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
  // Execution is a wait too: refresh so mid-run credentials mask results.
  refreshSecrets();
  const finalToolName = redactText(toolName, { secrets: resolvedSecrets() }) as ToolName;
  refreshSafeArgs();
  reRedactApprovalNote();
  // Redact before anything downstream: the store, transcript, and model all
  // receive this text. Explicit reads are exempt unless credential-shaped,
  // and credential files mask every assignment value (shape patterns alone
  // miss generic .env keys and credential URLs never configured in Forge).
  // Exempt reads still mask complete URL userinfo passwords.
  const credentialContext = hasCredentialPathData(result.data) || hasCredentialPathArg(args);
  const redactionOptions = { secrets: resolvedSecrets(), maskAllAssignments: credentialContext };
  const exempt = REDACTION_EXEMPT_TOOLS.has(toolName) && !credentialContext;
  const output = truncate(
    exempt ? maskUrlPasswords(result.output) : redactText(result.output, redactionOptions),
    60_000,
  );
  const safeData =
    result.data === undefined
      ? undefined
      : exempt
        ? maskUrlPasswordsDeep(result.data)
        : redactDeep(result.data, redactionOptions);
  if (persist) {
    deps.store!.updateToolCall(persistId, {
      status: resultStatus,
      tool: finalToolName,
      args: safeArgs,
      result: output,
      data: safeData ?? null,
      durationMs,
    });
  }
  safeEmit(deps.emit, {
    type: 'tool_result',
    callId,
    toolCallInstanceId,
    tool: finalToolName,
    status: resultStatus,
    output,
    data: safeData,
    durationMs,
  });
  if (askedInteractionId !== undefined) {
    safeEmit(deps.emit, {
      type: 'question_answered',
      callId,
      interactionId: askedInteractionId,
      toolCallInstanceId,
      answer: output.startsWith('User answered:') ? output.slice(14).trimStart() : '',
    });
  }
  history.push({
    role: 'tool',
    toolCallId: callId,
    name: finalToolName,
    content: output,
  });
  if (hooks && hooks.postToolUse.length > 0) {
    try {
      await firePostToolUseHooks(
        hooks.postToolUse,
        {
          ...hookPayload,
          // Rebuilt from originals with the latest set, so credentials added during waits are covered.
          args: redactToolArgs(args, resolvedSecrets()),
          status: resultStatus,
          // Redact the full output before truncating so no secret splits at the cap boundary.
          output: truncate(redactText(result.output, redactionOptions), 60_000),
          durationMs,
        },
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
