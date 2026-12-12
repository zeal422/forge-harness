import type { ApprovalRequest, PermissionMode } from '../types';
import type { AgentEvent } from './types';
import type { AgentConfig } from './agents';
import { findAgent } from './agents';
import type { HookConfig } from './hooks';
import type { PermissionRule } from './permissions';
import type { Summarizer } from './compaction';
import type { ToolContext, ToolDefinition } from '../tools/types';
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
  summarizer?: Summarizer;
  maxHistoryChars?: number;
  dynamicTools?: ToolDefinition[];
  hooks?: HookConfig;
  sandbox?: { network: boolean };
  /** Custom agents from .forge/agents, resolvable by name. */
  agents?: readonly AgentConfig[];
  /** Configured secrets, redacted from subagent tool output exactly like the main loop. */
  secrets?: ReadonlyArray<string> | (() => ReadonlyArray<string>);
}): NonNullable<ToolContext['runSubagent']> {
  return async ({ description, prompt, maxTurns, agent: agentName }) => {
    const agent = agentName ? findAgent(base.agents ?? [], agentName) : undefined;
    if (agentName && !agent) {
      const available = base.agents?.map((item) => item.name).join(', ') || 'none defined';
      return `Unknown agent "${agentName}". Custom agents available: ${available}.`;
    }
    const result = await runAgentLoop({
      sessionId: base.sessionId,
      prompt: `${description}\n\n${prompt}`,
      llm: base.llm,
      model: agent?.model || base.model,
      permissionMode: base.permissionMode,
      workspace: base.workspace,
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
      allowedTools: agent?.tools ? new Set(agent.tools) : base.allowedTools,
      toolFilter: agent?.tools ? new Set(agent.tools) : undefined,
      agentInstructions: agent?.instructions,
      permissionRules: base.permissionRules,
      summarizer: base.summarizer,
      maxHistoryChars: base.maxHistoryChars,
      persist: false,
      dynamicTools: base.dynamicTools,
      hooks: base.hooks,
      sandbox: base.sandbox,
      secrets: base.secrets,
    });
    return result.finalText;
  };
}
