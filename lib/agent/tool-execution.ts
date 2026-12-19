import type { TodoItem, ToolName } from '../types';
import { truncate } from '../utils';
import type { AgentMessage } from './types';
import { DEFAULT_TOOL_TIMEOUT_MS, type RunDeps } from './run-types';
import type { ToolDefinition, ToolResult } from '../tools/types';
import { firePostToolUseHooks, firePreToolUseHooks } from './hooks';
import { evaluatePermission, specifierForTool } from './permissions';
import { hasCredentialPathArg, hasCredentialPathData, redactToolArgs } from './run-secrets';
import { safeEmit } from './history';
import { redactDeep, redactText, REDACTION_EXEMPT_TOOLS } from '../security/redact';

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
  // A getter resolves fresh per call so mid-run credentials join the set.
  // The initial lookup is forced: it feeds outward surfaces (the tool_call
  // event and the persisted row) before any wait can refresh it later.
  const asSecretList = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
  type SecretsGetter = (force?: boolean) => ReadonlyArray<string>;
  const callSecretsGetter = (getter: SecretsGetter, force = false): string[] => {
    try {
      return asSecretList(getter(force));
    } catch {
      return [];
    }
  };
  const secretsGetter = typeof deps.secrets === 'function' ? (deps.secrets as SecretsGetter) : null;
  let resolvedSecrets = secretsGetter
    ? callSecretsGetter(secretsGetter, true)
    : asSecretList(deps.secrets ?? []);
  const refreshSecrets = (): ReadonlyArray<string> => {
    if (secretsGetter) {
      // Forced refresh at continuation points (after approval, hook and
      // execution waits) bypasses the runner TTL cache, so credentials
      // added during the wait join before any protected surface is built.
      // Keep the union observed during this call so a credential rotated
      // away mid-call still masks call-start values. A malformed or
      // throwing getter degrades to no new secrets.
      resolvedSecrets = [
        ...new Set([...resolvedSecrets, ...callSecretsGetter(secretsGetter, true)]),
      ];
    }
    return resolvedSecrets;
  };
  // Arguments cross several boundaries the result redactor never sees:
  // persisted tool-call rows (resent to the provider from stored history),
  // SSE events, approval payloads and HTTP hook payloads. Everything
  // outward gets the redacted copy; the tool itself still runs the
  // original arguments, and permission evaluation keeps the originals too.
  const safeArgs = redactToolArgs(args, resolvedSecrets);
  // Refreshes mutate this object in place: the pending approval holds this
  // reference, so listPending sees the re-redacted args after a wait.
  const refreshSafeArgs = (): Record<string, unknown> => {
    const fresh = redactToolArgs(args, resolvedSecrets);
    for (const key of Object.keys(safeArgs)) delete safeArgs[key];
    Object.assign(safeArgs, fresh);
    return safeArgs;
  };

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
        args: safeArgs,
      }).id
    : callId;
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
      content: redactText(approvalNote, { secrets: resolvedSecrets }),
    };
    history.push(approvalNoteEntry);
  };
  // Rewrite the pushed entry with the final set after execution.
  const reRedactApprovalNote = (): void => {
    if (approvalNoteEntry && approvalNote) {
      approvalNoteEntry.content = redactText(approvalNote, { secrets: resolvedSecrets });
    }
  };
  safeEmit(deps.emit, {
    type: 'tool_call',
    callId,
    messageId: ctx.messageId,
    tool: toolName,
    args: safeArgs,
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
    const output = redactText(`Permission denied: ${permission.reason}`, {
      secrets: resolvedSecrets,
    });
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
    const reason = redactText(permission.reason, { secrets: resolvedSecrets });
    safeEmit(deps.emit, {
      type: 'approval_required',
      callId,
      tool: toolName,
      args: safeArgs,
      reason,
    });
    const approval = await deps.requestApproval(
      {
        callId,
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
    // The approval wait may have spanned a credential change: refresh
    // before the denial output below and before hook payloads are built.
    refreshSecrets();
    safeEmit(deps.emit, { type: 'approval_resolved', callId, decision: approval.decision });
    if (approval.decision !== 'allow') {
      const comment = approval.comment?.trim();
      const output = redactText(
        comment
          ? `Permission denied by the user: ${comment}. Do not retry the same action without changing your approach or asking for clarification.`
          : 'Permission denied by the user. Do not retry the same action without changing your approach or asking for clarification.',
        { secrets: resolvedSecrets },
      );
      refreshSafeArgs();
      if (persist) {
        deps.store!.updateToolCall(persistId, {
          status: 'denied',
          args: safeArgs,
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
    refreshSafeArgs();
    if (persist) {
      deps.store!.updateToolCall(persistId, { status: 'running', args: safeArgs });
    }
    if (approval.comment?.trim()) {
      approvalNote = `[Note attached to your approval of ${toolName}] ${approval.comment.trim()}`;
    }
  }

  // preToolUse hooks fire last: a call already denied by rules or the
  // user should not wake external systems, but a hook can still stop it.
  const hookPayload = { callId, tool: toolName, args: safeArgs };
  if (deps.hooks && deps.hooks.preToolUse.length > 0) {
    const verdict = await firePreToolUseHooks(deps.hooks.preToolUse, hookPayload, {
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
        secrets: resolvedSecrets,
      });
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
      pushApprovalNote();
      history.push({ role: 'tool', toolCallId: callId, name: toolName, content: output });
      return { aborted: false, counted: false, history };
    }
  }

  pushApprovalNote();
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
        secrets: () => refreshSecrets(), // live: bash resolves at redaction time
        store: deps.store,
        emit: deps.emit,
        setTodos: ctx.setTodos,
        askUser: (question, options, optionIds, displayOptions) =>
          deps.askUser(question, options, callId, optionIds, displayOptions),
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
  // Execution itself is a wait too: refresh once more so a credential
  // added while the tool ran still masks its result and data blob.
  refreshSecrets();
  refreshSafeArgs();
  reRedactApprovalNote();
  // Redact before anything downstream: the store, the transcript and the model
  // all receive this text. Explicit file reads are exempt because the user
  // asked to see exactly that content, unless the file is credential-shaped.
  // Credential files mask every assignment value: shape patterns alone miss
  // generic .env keys and credential-bearing URLs when those secrets were
  // never configured in Forge.
  const credentialContext = hasCredentialPathData(result.data) || hasCredentialPathArg(args);
  const redactionOptions = { secrets: resolvedSecrets, maskAllAssignments: credentialContext };
  const exempt = REDACTION_EXEMPT_TOOLS.has(toolName) && !credentialContext;
  const output = truncate(
    exempt ? result.output : redactText(result.output, redactionOptions),
    60_000,
  );
  const safeData =
    exempt || result.data === undefined ? result.data : redactDeep(result.data, redactionOptions);

  if (persist) {
    deps.store!.updateToolCall(persistId, {
      status: resultStatus,
      args: safeArgs,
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
      answer: output.startsWith('User answered:') ? output.slice(14).trimStart() : '',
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
        {
          ...hookPayload,
          // Rebuilt from originals with the latest set, so credentials added during waits are covered.
          args: redactToolArgs(args, resolvedSecrets),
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
