import type { HarnessStore } from '../db';
import type { ApprovalRequest, PermissionMode, TokenUsage } from '../types';
import type { AgentEvent, AgentImage, LLMClient } from './types';
import type { Summarizer } from './compaction';
import type { PermissionRule } from './permissions';
import type { AgentConfig } from './agents';
import type { ProjectInstructions } from './prompts';
import type { WorkspaceSkill } from './skills';
import type { ToolContext, ToolDefinition } from '../tools/types';
import type { BackgroundTaskQueue } from './background';
import type { HookConfig } from './hooks';
import type { ApprovalResponse } from './run-registry';

export interface RunResult {
  runId: string;
  status: 'completed' | 'aborted' | 'error' | 'max_turns';
  /** Fatal failure text when `status` is `error`; absent otherwise. */
  error?: string;
  finalText: string;
  usage: TokenUsage;
  toolCalls: number;
  turns: number;
  durationMs: number;
  costUsd: number;
}

export interface RunDeps {
  sessionId: string;
  prompt: string;
  llm: LLMClient;
  store?: HarnessStore;
  model: string;
  permissionMode: PermissionMode;
  workspace: string;
  dataDir: string;
  /** Revalidates the runner-captured workspace identity; absent for direct loop callers. */
  assertWorkspace?: () => void;
  signal: AbortSignal;
  emit: (event: AgentEvent) => void;
  requestApproval: (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalResponse>;
  askUser: (
    question: string,
    options: string[] | undefined,
    callId: string,
    optionIds: string[] | undefined,
    displayOptions: string[] | undefined,
    interactionId: string,
    toolCallInstanceId: string | undefined,
  ) => Promise<string>;
  maxTurns?: number;
  toolTimeoutMs?: number;
  runId?: string;
  summarizer?: Summarizer;
  maxHistoryChars?: number;
  allowedTools?: Set<string>;
  /** forge.json + persisted permission rules, evaluated before mode logic. */
  permissionRules?: ReadonlyArray<PermissionRule>;
  /** Rules remembered by "always allow" decisions during this run. */
  runScopedRules?: () => ReadonlyArray<PermissionRule>;
  /** Images attached to this run's opening prompt (vision input). */
  promptImages?: AgentImage[];
  /** Custom agents from .forge/agents: listed in the prompt, callable by name. */
  agents?: readonly AgentConfig[];
  /** Workspace skills from .forge/skills: listed in the prompt, loadable by id. */
  skills?: readonly WorkspaceSkill[];
  /** Configured secrets for redaction: a snapshot, or a getter; post-wait continuations pass force=true. */
  secrets?: ReadonlyArray<string> | ((force?: boolean) => ReadonlyArray<string>);
  /** When set (custom agent), the run only sees these tools by name. */
  toolFilter?: ReadonlySet<string>;
  /** Extra system instructions for a custom agent run. */
  agentInstructions?: string;
  /**
   * Instruction snapshot collected once by the session runner. When
   * provided (including null), the loop does not re-read instruction files;
   * direct loop callers omit it and keep the collect-here fallback.
   */
  instructions?: ProjectInstructions | null;
  isSubagent?: boolean;
  runSubagent?: ToolContext['runSubagent'];
  persist?: boolean;
  /** Provider id, used for cost estimates; absent means no pricing. */
  providerId?: string;
  /** Cheaper model for compaction summaries (forge.json smallModel). */
  smallModel?: string;
  /** MCP tools registered for this run. */
  dynamicTools?: ToolDefinition[];
  /** HTTP hooks from forge.json. */
  hooks?: HookConfig;
  /** Test seam: fetch implementation for hook requests. */
  hookFetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Namespace sandbox policy for bash; network off unless enabled. */
  sandbox?: { network: boolean };
  /** Mid-run steering: queued user messages flushed at turn boundaries. */
  drainQueuedMessages?: () => string[];
  /** Finished background subagent results injected at turn boundaries. */
  backgroundSubagents?: BackgroundTaskQueue;
  /**
   * When false the loop does not emit `run_completed` in its finally; the
   * caller owns the terminal event (the session runner emits it after
   * delivering late background results, so completion stays last).
   */
  emitRunCompleted?: boolean;
}

export const DEFAULT_TOOL_TIMEOUT_MS = 20 * 60 * 1000;
