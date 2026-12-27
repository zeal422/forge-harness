import type { AgentEvent } from '../agent/types';
import type { ToolName, ToolRisk, TodoItem } from '../types';
import type { AgentConfig } from '../agent/agents';
import type { WorkspaceSkill } from '../agent/skills';
import type { HarnessStore } from '../db';

export interface ToolResult {
  output: string;
  data?: unknown;
}

export interface ToolContext {
  sessionId: string;
  callId: string;
  /** Durable instance id of this invocation; always set by tool-execution. */
  toolCallInstanceId: string;
  workspace: string;
  dataDir: string;
  /** Revalidates the runner-captured workspace identity before mutations; absent for direct tool callers. */
  assertWorkspace?: () => void;
  signal: AbortSignal;
  todos: TodoItem[];
  /** Namespace sandbox policy for bash; absent means run unsandboxed. */
  sandbox?: { network: boolean };
  /** Configured secret values redacted from bash and web output. A getter resolves live at each redaction point. */
  secrets?: ReadonlyArray<string> | (() => ReadonlyArray<string>);
  /** Store for tools that resolve provider credentials themselves (web search). */
  store?: HarnessStore;
  /** Custom agents from .forge/agents, resolvable by the subagent tool. */
  agents?: readonly AgentConfig[];
  /** Workspace skills from .forge/skills, loadable by id via the skill tool. */
  skills?: readonly WorkspaceSkill[];
  emit: (event: AgentEvent) => void;
  setTodos: (todos: TodoItem[]) => void;
  askUser: (
    question: string,
    options: string[] | undefined,
    optionIds: string[] | undefined,
    displayOptions: string[] | undefined,
    interactionId: string,
    toolCallInstanceId: string | undefined,
  ) => Promise<string>;
  runSubagent?: (input: {
    description: string;
    prompt: string;
    /** Owning tool call id, so background logs attach to the tool card. */
    callId?: string;
    /** Owning durable instance id, carried on background start logs. */
    toolCallInstanceId?: string;
    maxTurns?: number;
    /** True runs the subagent detached; the tool returns immediately. */
    background?: boolean;
    /** Name of a custom agent from .forge/agents to delegate to. */
    agent?: string;
  }) => Promise<string>;
}

export interface ToolDefinition {
  name: ToolName;
  label: string;
  description: string;
  risk: ToolRisk;
  /**
   * Optional per-call risk refinement (e.g. bash classifies read-only
   * commands as `read`). When absent, the static `risk` applies.
   */
  evaluateRisk?: (args: Record<string, unknown>) => ToolRisk;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export function text(output: string, data?: unknown): ToolResult {
  return { output, data };
}

export function formatJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export function assertUnaborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ToolInputError('Operation aborted.');
  }
}
