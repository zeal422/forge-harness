import { randomUUID } from 'node:crypto';
import { loadForgeConfig } from '../config';
import { getStore, resolveDataDir, type HarnessStore } from '../db';
import type { PermissionMode } from '../types';
import { resolveWorkspaceForSession } from '../session-workspace';
import { errorMessage } from '../utils';
import { collectPermissionRules } from './permissions';
import type { LLMClient } from './types';
import { runAgentLoop, type RunResult } from './loop';
import { createSessionRunSubagent } from './session-subagent';
import { deliverLateBackgroundResults } from './background';

export { formatLateSubagentResult } from './background';
export { reconcileStaleSessionRun } from './session-stale';
import { getRunRegistry } from './run-registry';
import { collectGuardedSecrets, createRunSecretGetter } from './run-secrets';
import { redactText } from '../security/redact';
import type { AgentEvent } from './types';
import { runSetupPhase } from './setup-phase';
import { createMcpToolset, type McpToolset } from '../tools/mcp';
import { createLLMClientFor } from '../providers/llm-factory';
import { loadCustomAgents } from './agents';
import { collectProjectInstructions } from './prompts';
import { loadWorkspaceSkills } from './skills';
import { loadWorkspaceCommands } from './custom-commands';

export interface StartRunOptions {
  sessionId: string;
  prompt: string;
  /** Images attached to the opening prompt (validated by the caller). */
  images?: Array<{ mediaType: string; data: string }>;
  model?: string;
  providerId?: string;
  permissionMode?: PermissionMode;
  emit: (event: AgentEvent) => void;
  /** Called with the run id once this run has claimed the session. */
  onRunClaimed?: (runId: string) => void;
  /** Test seam: build the LLM client for a provider instead of the real factory. */
  llmFactory?: (providerId: string) => Promise<LLMClient>;
  /** Test seam: use an isolated store instead of the process singleton. */
  store?: HarnessStore;
  /** Test seam: override the workspace and data directories. */
  workspace?: string;
  dataDir?: string;
}

function failedRun(runId: string, error?: string): RunResult {
  return {
    runId,
    status: 'error',
    ...(error ? { error } : {}),
    finalText: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    toolCalls: 0,
    turns: 0,
    durationMs: 0,
    costUsd: 0,
  };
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
  const workspace = options.workspace ?? resolveWorkspaceForSession(store, session);
  const dataDir = options.dataDir ?? resolveDataDir();

  const registry = getRunRegistry();
  const runId = randomUUID();
  const run = registry.start(options.sessionId, runId, workspace);
  // Atomic persisted claim before any run effect beyond the local registry
  // reservation (one process per database file, see docs/development.md).
  let claimed: boolean;
  try {
    claimed = store.claimSessionRun(
      options.sessionId,
      {
        model: options.model,
        providerId: options.providerId,
        permissionMode,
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
  options.onRunClaimed?.(runId);
  const signal = run.controller.signal;
  const emit = options.emit;

  // MCP clients and custom agents are per-run locals, always torn down below.
  let mcp: McpToolset | null = null;
  // Exactly one terminal event per claimed run, including pre-loop throws.
  let completionEmitted = false;
  const finishRun = (status: 'completed' | 'error' | 'aborted') => {
    const leftover = registry.finish(options.sessionId, status);
    // Steering queued after the loop's final drain persists to the
    // transcript here, before the claim release below lets a new run in.
    for (const content of leftover) {
      try {
        store.appendMessage(options.sessionId, 'user', content);
      } catch (error) {
        // The client was told this steering was accepted, so a failed
        // insert must log loudly instead of vanishing silently.
        console.error(
          `Failed to persist queued steering message for session ${options.sessionId}:`,
          error,
        );
      }
    }
    try {
      // Conditional on claim ownership: the loop already persisted the
      // final status on its normal path; this covers exits before the loop
      // ran and can never overwrite a newer run's claim.
      store.releaseSessionRun(options.sessionId, runId, status === 'error' ? 'error' : 'idle');
    } catch (error) {
      // Reporting the outcome matters more than persisting it here.
      console.error(`Failed to release session run claim for session ${options.sessionId}:`, error);
    }
    mcp?.dispose();
  };

  // A signal aborted before/during the claim must not run setup or the
  // loop: the prompt would persist as an orphan with no response.
  if (signal.aborted) {
    finishRun('aborted');
    return {
      runId,
      status: 'aborted',
      finalText: '',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      toolCalls: 0,
      turns: 0,
      durationMs: 0,
      costUsd: 0,
    };
  }

  // Hoisted above the try so the outer catch can redact with current secrets.
  const getConfiguredSecrets = createRunSecretGetter(store);

  try {
    // Project configuration drives everything below; invalid forge.json keeps rules, defaults other knobs.
    const loaded = loadForgeConfig(workspace);

    const sandboxPolicy =
      loaded.config.sandbox.mode === 'namespace'
        ? { network: loaded.config.sandbox.network }
        : undefined;

    // Plan mode never executes project config (MCP below, setup later).
    const planMode = permissionMode === 'plan';
    const configuredHooks = Object.values(loaded.config.hooks).some((list) => list.length > 0);
    const hooks = planMode ? { preToolUse: [], postToolUse: [], runEnd: [] } : loaded.config.hooks;
    const hasProjectCommands =
      Object.keys(loaded.config.mcpServers).length > 0 ||
      loaded.config.sandbox.setup.length > 0 ||
      configuredHooks;

    // Seed the retained secret set before the first await (MCP startup):
    // a credential rotated away during startup or client creation must
    // stay masked in setup echoes and the setup bash log.
    getConfiguredSecrets();

    // MCP tools connect before permission rules load so forge.json rules can
    // reference them by name; the per-run tool list travels through RunDeps.
    if (!planMode && Object.keys(loaded.config.mcpServers).length > 0) {
      mcp = await createMcpToolset(loaded.config.mcpServers, { workspace, signal });
    }

    const customAgents = loadCustomAgents(workspace);
    // Skills load in plan mode too: they are read-only until the model
    // calls the skill tool, same as custom agent definitions.
    const loadedSkills = loadWorkspaceSkills(workspace);
    // Custom command problems surface like skill problems in every mode;
    // templates themselves are re-read at invoke time, not held per run.
    const loadedCommands = loadWorkspaceCommands(workspace);
    const dynamicToolNames = (mcp?.tools ?? []).map((tool) => tool.name);
    const agentWarnings = [
      ...loaded.errors,
      ...customAgents.errors,
      ...loadedCommands.errors,
      ...loadedSkills.errors,
    ].slice(0, 10);
    if (planMode && hasProjectCommands) {
      agentWarnings.push(
        'forge.json setup commands, MCP servers, and HTTP hooks are skipped in plan mode.',
      );
    }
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
      const message = redactText(errorMessage(error), { secrets: getConfiguredSecrets(true) });
      emit({ type: 'error', message, fatal: true });
      completionEmitted = true;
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
      return failedRun(run.runId, message);
    }

    // Codex-style setup phase: dependency installs run with the network on and
    // no namespace, then the agent loop starts under the sandbox policy.
    if (!planMode && loaded.config.sandbox.setup.length > 0) {
      await runSetupPhase(
        loaded.config.sandbox.setup,
        workspace,
        dataDir,
        signal,
        emit,
        () => getConfiguredSecrets(true), // forced: setup output must not lag the 30s TTL
      );
    }

    // Instructions load once here, after setup, in every mode (they are
    // read-only) so setup-generated instruction files are included and
    // the loop and subagents share this snapshot instead of re-reading.
    const instructions = collectProjectInstructions(workspace);
    if (instructions?.errors?.length) {
      emit({ type: 'config_warning', messages: instructions.errors.slice(0, 10) });
    }

    const { backgroundTasks, runSubagent } = createSessionRunSubagent({
      sessionId: options.sessionId,
      llm,
      model,
      permissionMode,
      workspace,
      dataDir,
      signal,
      emit,
      allowedTools: run.allowedTools,
      permissionRules,
      dynamicTools: mcp?.tools ?? [],
      hooks,
      sandboxPolicy,
      customAgents: customAgents.agents,
      skills: loadedSkills.skills,
      instructions,
      getConfiguredSecrets,
      registry,
    });

    const result = await runAgentLoop({
      // The claimed run id is the loop run id: run_started, fallback call
      // ids and the returned result all correlate with the claim owner.
      runId,
      // The runner emits run_completed after late background delivery so
      // the terminal event never precedes synthetic transcript messages.
      emitRunCompleted: false,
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
      askUser: (
        question,
        questionOptions,
        callId,
        optionIds,
        displayOptions,
        interactionId,
        toolCallInstanceId,
      ) =>
        registry.requestQuestion(
          options.sessionId,
          {
            callId,
            interactionId,
            toolCallInstanceId: toolCallInstanceId ?? callId,
            question,
            options: questionOptions,
            optionIds,
            createdAt: new Date().toISOString(),
          },
          signal,
          displayOptions,
        ),
      allowedTools: run.allowedTools,
      permissionRules,
      runScopedRules: () => registry.getScopedRules(options.sessionId),
      drainQueuedMessages: () => registry.drainQueuedMessages(options.sessionId),
      backgroundSubagents: backgroundTasks,
      runSubagent,
      agents: customAgents.agents,
      skills: loadedSkills.skills,
      instructions,
      dynamicTools: mcp?.tools ?? [],
      hooks,
      sandbox: sandboxPolicy,
      secrets: getConfiguredSecrets,
    });

    // Late background results (redacted, persisted, then emitted) all land
    // before run_completed below; tasks outliving the grace window are
    // cancelled there so nothing runs on against the released session.
    await deliverLateBackgroundResults({
      tasks: backgroundTasks,
      sessionId: options.sessionId,
      signal,
      secrets: getConfiguredSecrets,
      appendUserMessage: (content) => {
        store.appendMessage(options.sessionId, 'user', content);
      },
      emit,
      // Pending tasks being cancelled must not leave an MCP server call
      // running against the workspace after the claim releases.
      onCancelPending: () => mcp?.dispose(),
    });

    completionEmitted = true;
    emit({
      type: 'run_completed',
      status: result.status,
      ...(result.status === 'error' && result.error ? { error: result.error } : {}),
      stats: {
        usage: result.usage,
        toolCalls: result.toolCalls,
        turns: result.turns,
        durationMs: result.durationMs,
        costUsd: result.costUsd,
      },
    });
    finishRun(
      result.status === 'error' ? 'error' : result.status === 'aborted' ? 'aborted' : 'completed',
    );
    return result;
  } catch (error) {
    // Anything thrown between registry.start() and here (workspace mkdir,
    // SQLite busy, MCP connect, setup phase) must still release the session;
    // otherwise every later run would fail with "already active" forever.
    const message = redactText(errorMessage(error), { secrets: getConfiguredSecrets(true) });
    try {
      emit({ type: 'error', message, fatal: true });
    } catch {
      // The client may be gone; the registry cleanup below still runs.
    }
    if (!completionEmitted) {
      completionEmitted = true;
      try {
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
      } catch {
        // The client may be gone; the registry cleanup below still runs.
      }
    }
    finishRun('error');
    return failedRun(run.runId, message);
  }
}

export function abortSessionRun(sessionId: string, runId?: string): boolean {
  return getRunRegistry().abort(sessionId, runId);
}

export function isSessionRunning(sessionId: string): boolean {
  return getRunRegistry().isRunning(sessionId);
}

/**
 * True when a run of another session is writing to the same workspace, so a
 * rewind of this session cannot restore files underneath a live sibling run.
 */
export function isWorkspaceRunning(workspace: string, excludeSessionId?: string): boolean {
  return getRunRegistry().isWorkspaceInUse(workspace, excludeSessionId);
}

export function queueSessionMessage(sessionId: string, content: string): boolean {
  return getRunRegistry().queueUserMessage(sessionId, content);
}

export function getPendingInteractions(sessionId: string, secrets?: ReadonlyArray<string>) {
  return getRunRegistry().listPending(sessionId, secrets ?? collectGuardedSecrets());
}
