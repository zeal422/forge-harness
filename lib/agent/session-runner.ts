import { randomUUID } from 'node:crypto';
import { loadForgeConfig } from '../config';
import { getStore, resolveDataDir, type HarnessStore } from '../db';
import { isVercelDeployment } from '../deploy-target';
import type { PermissionMode, SessionDetail } from '../types';
import { getWorkspacePath } from '../workspace';
import { collectPermissionRules } from './permissions';
import type { LLMClient } from './types';
import { runAgentLoop, type RunResult } from './loop';
import { createSubagentRunner } from './subagent';
import { BackgroundTaskQueue, MAX_BACKGROUND_SUBAGENTS } from './background';
import { getRunRegistry, type RunRegistry } from './run-registry';
import { collectConfiguredSecrets, redactText } from '../security/redact';
import type { AgentEvent } from './types';
import { runBash } from '../tools/bash';
import { createMcpToolset, type McpToolset } from '../tools/mcp';
import { createLLMClientFor } from '../providers/llm-factory';
import { loadCustomAgents } from './agents';

export interface StartRunOptions {
  sessionId: string;
  prompt: string;
  /** Images attached to the opening prompt (validated by the caller). */
  images?: Array<{ mediaType: string; data: string }>;
  model?: string;
  providerId?: string;
  permissionMode?: PermissionMode;
  emit: (event: AgentEvent) => void;
  /** Test seam: build the LLM client for a provider instead of the real factory. */
  llmFactory?: (providerId: string) => Promise<LLMClient>;
  /** Test seam: use an isolated store instead of the process singleton. */
  store?: HarnessStore;
  /** Test seam: override the workspace and data directories. */
  workspace?: string;
  dataDir?: string;
}

function failedRun(runId: string): RunResult {
  return {
    runId,
    status: 'error',
    finalText: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    toolCalls: 0,
    turns: 0,
    durationMs: 0,
    costUsd: 0,
  };
}

/** Runs forge.json sandbox.setup commands unsandboxed before the agent loop. */
async function runSetupPhase(
  commands: readonly string[],
  workspace: string,
  dataDir: string,
  signal: AbortSignal,
  emit: (event: AgentEvent) => void,
  secrets: ReadonlyArray<string>,
): Promise<void> {
  for (const command of commands) {
    // The command line is echoed to the UI twice (before and after the run);
    // a secret pasted into a forge.json setup line must not survive either
    // echo. The raw command still runs — only displayed forms are masked.
    const safeCommand = redactText(command, { secrets });
    emit({ type: 'subagent_log', callId: 'setup', message: `$ ${safeCommand}` });
    try {
      // Setup output reaches subagent_log events and the persisted bash log
      // without passing the tool choke point, so it redacts here like every
      // other runBash call.
      const result = await runBash({
        command,
        workspace,
        dataDir,
        signal,
        timeoutMs: 300_000,
        secrets,
      });
      const summary = [
        `$ ${safeCommand}`,
        result.stdout,
        result.stderr,
        `[setup exit code: ${result.exitCode}]`,
      ]
        .filter((part) => part && part.trim())
        .join('\n');
      emit({ type: 'subagent_log', callId: 'setup', message: summary.slice(0, 4000) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({
        type: 'subagent_log',
        callId: 'setup',
        message: `Setup command failed (the run continues): ${message}`,
      });
    }
  }
}

export async function startSessionRun(options: StartRunOptions): Promise<RunResult> {
  const store = options.store ?? getStore();
  const session = store.getSession(options.sessionId);
  if (!session) {
    throw new Error(`Session not found: ${options.sessionId}`);
  }
  const model = options.model ?? session.model;
  const providerId = options.providerId ?? session.providerId;
  const permissionMode = options.permissionMode ?? session.permissionMode;

  // Resolve workspace and data directories before taking any reservation
  // or claim, so a failure here leaves nothing to release.
  const workspace = options.workspace ?? getWorkspacePath(options.sessionId);
  const dataDir = options.dataDir ?? resolveDataDir();

  const registry = getRunRegistry();
  const runId = randomUUID();
  const run = registry.start(options.sessionId, runId);
  // Atomic persisted claim before any run effect beyond the local registry
  // reservation: a competing process sharing this database loses here even
  // when its own registry is empty. The local reservation is released again
  // when the claim loses or throws.
  let claimed: boolean;
  try {
    claimed = store.claimSessionRun(
      options.sessionId,
      {
        model: options.model,
        providerId: options.providerId,
        permissionMode: options.permissionMode,
      },
      runId,
    );
  } catch (error) {
    registry.finish(options.sessionId, 'error');
    throw error;
  }
  if (!claimed) {
    registry.finish(options.sessionId, 'error');
    throw new Error('A run is already active for this session.');
  }
  const signal = run.controller.signal;
  const emit = options.emit;

  // MCP clients and custom agents are per-run state: they live in locals and
  // are always torn down below, so concurrent runs cannot leak tools into
  // each other and a throw mid-setup can never leave the session locked.
  let mcp: McpToolset | null = null;
  let finished = false;
  const finishRun = (status: 'completed' | 'error' | 'aborted') => {
    if (finished) return;
    finished = true;
    registry.finish(options.sessionId, status);
    try {
      // Conditional on claim ownership: the loop already persisted the
      // final status on its normal path; this covers exits before the loop
      // ran and can never overwrite a newer run's claim.
      store.releaseSessionRun(options.sessionId, runId, status === 'error' ? 'error' : 'idle');
    } catch {
      // Reporting the outcome matters more than persisting it here.
    }
    mcp?.dispose();
  };

  try {
    // Refreshed on a short TTL instead of once per run: credential decryption
    // is the expensive part, and a credential added mid-run should join the
    // redaction set without waiting for the next run. Shared by the setup
    // phase, the agent loop, subagents and late background results.
    let secretsCache: { at: number; values: ReadonlyArray<string> } | null = null;
    const getConfiguredSecrets = (): ReadonlyArray<string> => {
      const now = Date.now();
      if (!secretsCache || now - secretsCache.at > 30_000) {
        secretsCache = { at: now, values: collectConfiguredSecrets(store) };
      }
      return secretsCache.values;
    };
    const configuredSecrets = getConfiguredSecrets();

    // Project configuration drives everything below; invalid forge.json files
    // keep their rules while the run continues with the other knobs defaulted.
    const loaded = loadForgeConfig(workspace);

    const sandboxPolicy =
      loaded.config.sandbox.mode === 'namespace'
        ? { network: loaded.config.sandbox.network }
        : undefined;

    // MCP tools connect before permission rules load so forge.json rules can
    // reference them by name; the per-run tool list travels through RunDeps.
    if (Object.keys(loaded.config.mcpServers ?? {}).length > 0) {
      mcp = await createMcpToolset(loaded.config.mcpServers, { workspace, signal });
    }

    const customAgents = loadCustomAgents(workspace);
    const dynamicToolNames = (mcp?.tools ?? []).map((tool) => tool.name);
    const agentWarnings = [...loaded.errors, ...customAgents.errors].slice(0, 10);
    if (agentWarnings.length > 0) {
      emit({ type: 'config_warning', messages: agentWarnings });
    }

    const permissionRules = collectPermissionRules(
      workspace,
      store,
      options.sessionId,
      dynamicToolNames,
    );

    let llm: LLMClient;
    try {
      llm = options.llmFactory
        ? await options.llmFactory(providerId)
        : await createLLMClientFor(store, providerId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({ type: 'error', message, fatal: true });
      emit({
        type: 'run_completed',
        status: 'error',
        error: message,
        stats: {
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          toolCalls: 0,
          turns: 0,
          durationMs: 0,
          costUsd: 0,
        },
      });
      finishRun('error');
      return failedRun(run.runId);
    }

    // Codex-style setup phase: dependency installs run with the network on and
    // no namespace, then the agent loop starts under the sandbox policy.
    if (loaded.config.sandbox.setup.length > 0) {
      await runSetupPhase(
        loaded.config.sandbox.setup,
        workspace,
        dataDir,
        signal,
        emit,
        configuredSecrets,
      );
    }

    const backgroundTasks = new BackgroundTaskQueue();
    const runSubagentImpl = createSubagentRunner({
      sessionId: options.sessionId,
      llm,
      model,
      permissionMode,
      workspace,
      dataDir,
      signal,
      emit,
      requestApproval: (request, approvalSignal) =>
        registry.requestApproval(options.sessionId, request, approvalSignal),
      allowedTools: run.allowedTools,
      permissionRules,
      dynamicTools: mcp?.tools ?? [],
      hooks: loaded.config.hooks,
      sandbox: sandboxPolicy,
      agents: customAgents.agents,
      secrets: getConfiguredSecrets,
    });

    const result = await runAgentLoop({
      sessionId: options.sessionId,
      prompt: options.prompt,
      promptImages: options.images,
      llm,
      store,
      model,
      permissionMode,
      workspace,
      dataDir,
      signal,
      emit,
      providerId,
      smallModel: loaded.config.smallModel,
      requestApproval: (request, approvalSignal) =>
        registry.requestApproval(options.sessionId, request, approvalSignal),
      askUser: (question, questionOptions, callId) =>
        registry.requestQuestion(
          options.sessionId,
          {
            callId: callId!,
            question,
            options: questionOptions,
            createdAt: new Date().toISOString(),
          },
          signal,
        ),
      allowedTools: run.allowedTools,
      permissionRules,
      runScopedRules: () => registry.getScopedRules(options.sessionId),
      drainQueuedMessages: () => registry.drainQueuedMessages(options.sessionId),
      backgroundSubagents: backgroundTasks,
      runSubagent: async ({ description, prompt, maxTurns, background, agent }) => {
        if (background) {
          const ok = backgroundTasks.start(description, () =>
            runSubagentImpl({ description, prompt, maxTurns, agent }),
          );
          if (!ok) {
            return `Background subagent limit reached (${MAX_BACKGROUND_SUBAGENTS} concurrent). Run this one in the foreground instead.`;
          }
          emit({
            type: 'subagent_log',
            callId: description,
            message: `Background subagent started: ${description}`,
          });
          return `Subagent "${description}" started in the background. Its result will arrive as a message when it completes.`;
        }
        return runSubagentImpl({ description, prompt, maxTurns, agent });
      },
      agents: customAgents.agents,
      dynamicTools: mcp?.tools ?? [],
      hooks: loaded.config.hooks,
      sandbox: sandboxPolicy,
      secrets: getConfiguredSecrets,
    });

    // Background subagents that outlived the loop deliver their results as
    // transcript messages so nothing the user asked for silently vanishes.
    if (backgroundTasks.size > 0) {
      try {
        const late = await backgroundTasks.waitAll(30_000, signal);
        for (const task of late) {
          const body = task.ok
            ? `[Background subagent completed] ${task.description}\n\n${task.result.slice(0, 20_000)}`
            : `[Background subagent failed] ${task.description}\n\n${task.result.slice(0, 4_000)}`;
          // This lands verbatim in the persisted transcript, so it gets the
          // same redaction contract as a tool result before the store or UI
          // ever sees it.
          const safe = redactText(body, { secrets: getConfiguredSecrets() });
          store.appendMessage(options.sessionId, 'user', safe);
          emit({ type: 'user_message', messageId: null, content: safe, synthetic: true });
        }
      } catch {
        // The abort signal fired; results die with the run.
      }
    }

    finishRun(
      result.status === 'error' ? 'error' : result.status === 'aborted' ? 'aborted' : 'completed',
    );
    return result;
  } catch (error) {
    // Anything thrown between registry.start() and here (workspace mkdir,
    // SQLite busy, MCP connect, setup phase) must still release the session;
    // otherwise every later run would fail with "already active" forever.
    const message = error instanceof Error ? error.message : String(error);
    try {
      emit({ type: 'error', message, fatal: true });
    } catch {
      // The client may be gone; the registry cleanup below still runs.
    }
    finishRun('error');
    return failedRun(run.runId);
  }
}

export function abortSessionRun(sessionId: string): boolean {
  return getRunRegistry().abort(sessionId);
}

export function isSessionRunning(sessionId: string): boolean {
  return getRunRegistry().isRunning(sessionId);
}

// Matches the pinned 300s route maxDuration: no hosted run can outlive it,
// so persisted `running` untouched for longer is provably a killed run.
const STALE_RUN_MS = 300_000;

/**
 * Decides whether a persisted `running` status with no local run still
 * blocks a new run, reconciling provably stale records to `error` first.
 * Returns true only when a run is credibly still active. The transition
 * is conditional on the observed record, so reconciliation can never
 * overwrite a newer claim or intervening write. Locally, persisted
 * `running` without a local run is stale by definition in the supported
 * single-process topology (an active local run takes the queue path
 * before this check); on Vercel only age past maxDuration proves it.
 */
export function reconcileStaleSessionRun(session: SessionDetail): boolean {
  if (session.status !== 'running') return false;
  if (isVercelDeployment() && Date.now() - Date.parse(session.updatedAt) <= STALE_RUN_MS) {
    return true;
  }
  const store = getStore();
  if (store.markSessionErrorIfUnchanged(session.id, session.updatedAt)) return false;
  const current = store.getSession(session.id);
  return current !== null && current.status === 'running';
}

export function queueSessionMessage(sessionId: string, content: string): boolean {
  return getRunRegistry().queueUserMessage(sessionId, content);
}

export function getPendingInteractions(sessionId: string): {
  approvals: ReturnType<RunRegistry['listPending']>['approvals'];
  questions: ReturnType<RunRegistry['listPending']>['questions'];
} {
  return getRunRegistry().listPending(sessionId);
}
