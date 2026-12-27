import type { ApprovalRequest, PermissionMode } from '../types';
import type { PermissionRule } from './permissions';
import type { AgentConfig } from './agents';
import type { ProjectInstructions } from './prompts';
import type { WorkspaceSkill } from './skills';
import type { ToolDefinition } from '../tools/types';
import type { HookConfig } from './hooks';
import type { AgentEvent, LLMClient } from './types';
import { createSubagentRunner } from './subagent';
import {
  BackgroundTaskQueue,
  backgroundSubagentStartLog,
  combineAbortSignals,
  MAX_BACKGROUND_SUBAGENTS,
} from './background';
import { getRunRegistry } from './run-registry';

export interface SessionSubagentDeps {
  sessionId: string;
  llm: LLMClient;
  model: string;
  permissionMode: PermissionMode;
  workspace: string;
  dataDir: string;
  signal: AbortSignal;
  emit: (event: AgentEvent) => void;
  allowedTools: Set<string>;
  permissionRules: PermissionRule[];
  /** Workspace trust captured at run start; defaults to trusted for direct callers. */
  workspaceTrusted?: boolean;
  /** Runner-captured workspace identity guard, inherited by every subagent. */
  assertWorkspace?: () => void;
  dynamicTools: ToolDefinition[];
  hooks: HookConfig;
  hookFetch?: (input: string, init?: RequestInit) => Promise<Response>;
  sandboxPolicy?: { network: boolean };
  customAgents: AgentConfig[];
  skills: readonly WorkspaceSkill[];
  instructions: ProjectInstructions | null;
  getConfiguredSecrets: (force?: boolean) => ReadonlyArray<string>;
  registry?: ReturnType<typeof getRunRegistry>;
}

/**
 * Builds the run's subagent base plus its `runSubagent` callback: foreground
 * calls reuse the shared runner, background calls start a detached task and
 * emit the start log under the owning tool call's instance id.
 */
export function createSessionRunSubagent(deps: SessionSubagentDeps): {
  backgroundTasks: BackgroundTaskQueue;
  runSubagent: (input: {
    description: string;
    prompt: string;
    callId?: string;
    toolCallInstanceId?: string;
    maxTurns?: number;
    background?: boolean;
    agent?: string;
  }) => Promise<string>;
} {
  const registry = deps.registry ?? getRunRegistry();
  const backgroundTasks = new BackgroundTaskQueue();
  const subagentBase = {
    sessionId: deps.sessionId,
    llm: deps.llm,
    model: deps.model,
    permissionMode: deps.permissionMode,
    workspace: deps.workspace,
    dataDir: deps.dataDir,
    signal: deps.signal,
    emit: deps.emit,
    requestApproval: (request: ApprovalRequest, approvalSignal: AbortSignal) =>
      registry.requestApproval(deps.sessionId, request, approvalSignal),
    allowedTools: deps.allowedTools,
    permissionRules: deps.permissionRules,
    workspaceTrusted: deps.workspaceTrusted ?? true,
    assertWorkspace: deps.assertWorkspace,
    dynamicTools: deps.dynamicTools,
    hooks: deps.hooks,
    hookFetch: deps.hookFetch,
    sandbox: deps.sandboxPolicy,
    agents: deps.customAgents,
    skills: deps.skills,
    instructions: deps.instructions,
    secrets: deps.getConfiguredSecrets,
  };
  const runSubagentImpl = createSubagentRunner(subagentBase);
  const runSubagent: ReturnType<typeof createSessionRunSubagent>['runSubagent'] = async ({
    description,
    prompt,
    maxTurns,
    background,
    agent,
    callId,
    toolCallInstanceId,
  }) => {
    if (background) {
      const ok = backgroundTasks.start(description, (taskSignal) =>
        // Per-task runner on a combined signal: the parent abort stops
        // it like the shared runner, and cancelling the task at run
        // end stops only this detached subagent.
        createSubagentRunner({
          ...subagentBase,
          signal: combineAbortSignals([deps.signal, taskSignal]),
        })({ description, prompt, maxTurns, agent }),
      );
      if (!ok) {
        return `Background subagent limit reached (${MAX_BACKGROUND_SUBAGENTS} concurrent). Run this one in the foreground instead.`;
      }
      deps.emit({
        type: 'subagent_log',
        ...backgroundSubagentStartLog({
          callId,
          ...(toolCallInstanceId !== undefined ? { toolCallInstanceId } : {}),
          description,
          secrets: deps.getConfiguredSecrets(true),
        }),
      });
      return `Subagent "${description}" started in the background. Its result will arrive as a message when it completes.`;
    }
    return runSubagentImpl({ description, prompt, maxTurns, agent });
  };
  return { backgroundTasks, runSubagent };
}
