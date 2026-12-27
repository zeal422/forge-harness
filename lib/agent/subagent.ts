import type { ApprovalRequest, PermissionMode } from '../types';
import type { AgentEvent } from './types';
import type { AgentConfig } from './agents';
import type { WorkspaceSkill } from './skills';
import { findAgent } from './agents';
import { effectiveHooks, type HookConfig } from './hooks';
import {
  effectiveAgentPermissionRules,
  stricterPermissionMode,
  type PermissionRule,
} from './permissions';
import type { Summarizer } from './compaction';
import type { ToolContext, ToolDefinition } from '../tools/types';
import type { ProjectInstructions } from './prompts';
import type { ApprovalResponse } from './run-registry';
import type { LLMClient } from './types';
import { runAgentLoop } from './loop';

/**
 * Builds the `runSubagent` callback injected into tool contexts. Subagents
 * reuse the main loop with an isolated history, a restricted tool set and no
 * persistence of their own.
 */
export function createSubagentRunner(base: {
  sessionId: string;
  llm: LLMClient;
  model: string;
  permissionMode: PermissionMode;
  workspace: string;
  dataDir: string;
  signal: AbortSignal;
  emit: (event: AgentEvent) => void;
  requestApproval: (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalResponse>;
  allowedTools?: Set<string>;
  permissionRules?: ReadonlyArray<PermissionRule>;
  /** Workspace trust captured at run start; defaults to trusted for direct callers. */
  workspaceTrusted?: boolean;
  /** Runner-captured workspace identity guard, inherited by subagent loops. */
  assertWorkspace?: () => void;
  summarizer?: Summarizer;
  maxHistoryChars?: number;
  dynamicTools?: ToolDefinition[];
  hooks?: HookConfig;
  hookFetch?: (input: string, init?: RequestInit) => Promise<Response>;
  sandbox?: { network: boolean };
  /** Custom agents from .forge/agents, resolvable by name. */
  agents?: readonly AgentConfig[];
  /** Workspace skills from .forge/skills, loadable by id. */
  skills?: readonly WorkspaceSkill[];
  /** Instruction snapshot shared with the parent run; subagents never re-read. */
  instructions?: ProjectInstructions | null;
  /** Configured secrets, redacted from subagent tool output exactly like the main loop. */
  secrets?: ReadonlyArray<string> | (() => ReadonlyArray<string>);
}): NonNullable<ToolContext['runSubagent']> {
  return async ({ description, prompt, maxTurns, agent: agentName }) => {
    const agent = agentName ? findAgent(base.agents ?? [], agentName) : undefined;
    if (agentName && !agent) {
      const available = base.agents?.map((item) => item.name).join(', ') || 'none defined';
      return `Unknown agent "${agentName}". Custom agents available: ${available}.`;
    }
    // An agent may narrow but never widen the parent run mode, and its
    // allow grants stop applying entirely in an untrusted workspace. A
    // plan-narrowed agent also inherits no project hooks: plan runs no
    // project-controlled execution in the main runner either.
    const effectiveMode = stricterPermissionMode(base.permissionMode, agent?.permissionMode);
    let result: Awaited<ReturnType<typeof runAgentLoop>>;
    try {
      result = await runAgentLoop({
        sessionId: base.sessionId,
        prompt: `${description}\n\n${prompt}`,
        llm: base.llm,
        model: agent?.model || base.model,
        permissionMode: effectiveMode,
        workspace: base.workspace,
        assertWorkspace: base.assertWorkspace,
        dataDir: base.dataDir,
        signal: base.signal,
        emit: (event) => {
          if (event.type === 'approval_required' || event.type === 'approval_resolved') {
            base.emit(event);
          }
        },
        requestApproval: base.requestApproval,
        askUser: async () => '',
        maxTurns: agent?.maxTurns ?? maxTurns,
        isSubagent: true,
        // The tools list restricts availability only; permission comes
        // from the parent run allowlist and rules, never from the list.
        allowedTools: base.allowedTools,
        toolFilter: agent?.tools ? new Set(agent.tools) : undefined,
        agentInstructions: agent?.instructions,
        permissionRules: effectiveAgentPermissionRules(
          base.permissionRules,
          agent?.permissionRules ?? [],
          base.workspaceTrusted ?? true,
        ),
        summarizer: base.summarizer,
        maxHistoryChars: base.maxHistoryChars,
        persist: false,
        dynamicTools: base.dynamicTools,
        // Untrusted workspaces forward no project hooks at all, whoever
        // built the base; plan narrowing drops them through effectiveHooks.
        hooks:
          base.workspaceTrusted === false ? undefined : effectiveHooks(base.hooks, effectiveMode),
        hookFetch: base.hookFetch,
        sandbox: base.sandbox,
        skills: base.skills,
        instructions: base.instructions,
        secrets: base.secrets,
      });
    } catch {
      // Setup before the loop's own try block can reject before any status
      // exists. Raw exception text has no content-free or redaction
      // guarantee, so normalize it here before foreground tool handling or
      // the background queue can deliver it. A rejection landing because
      // the parent signal aborted keeps the aborted wording.
      throw new Error(base.signal.aborted ? 'Subagent was aborted.' : 'Subagent failed.');
    }
    // Failure text comes only from the status category. The loop's raw
    // error-event message can carry provider or tool text, so it is never
    // forwarded into subagent results.
    switch (result.status) {
      case 'completed':
        return result.finalText;
      case 'aborted':
        throw new Error('Subagent was aborted.');
      case 'max_turns':
        throw new Error('Subagent stopped after reaching its turn limit.');
      case 'error':
      default:
        throw new Error('Subagent failed.');
    }
  };
}
