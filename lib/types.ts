export type PermissionMode = 'auto' | 'default' | 'plan';

export type SessionStatus = 'idle' | 'running' | 'error';

/**
 * The thirteen built-in tools plus dynamically registered ones. MCP tools enter
 * the registry as `mcp_<server>_<tool>` at run start, so the name space is
 * open; `(string & {})` keeps autocomplete for the static names while letting
 * dynamic tools type-check.
 */
export type ToolName =
  | 'bash'
  | 'read_file'
  | 'write_file'
  | 'edit_file'
  | 'list_dir'
  | 'glob'
  | 'grep'
  | 'web_search'
  | 'fetch_url'
  | 'todo_write'
  | 'ask_user'
  | 'subagent'
  | 'skill'
  | (string & {});

export type ToolRisk = 'read' | 'write' | 'execute' | 'network' | 'interactive';

export type ToolStatus =
  'running' | 'awaiting_approval' | 'waiting' | 'success' | 'error' | 'denied' | 'interrupted';

export type TodoStatus = 'pending' | 'in_progress' | 'completed';
export type TodoPriority = 'high' | 'medium' | 'low';

export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
  priority?: TodoPriority;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface RunStats {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  toolCalls: number;
  turns: number;
  durationMs: number;
  /** Accumulated USD cost from published model pricing; 0 when unknown. */
  costUsd: number;
  /** Provider of the most recent run; absent when no run has finished yet. */
  providerId?: string;
  /** Model of the most recent run; absent when no run has finished yet. */
  model?: string;
}

export const EMPTY_STATS: RunStats = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  toolCalls: 0,
  turns: 0,
  durationMs: 0,
  costUsd: 0,
};

export interface ToolCallRecord {
  id: string;
  /** Durable instance id: the persisted row id (or a UUID for non-persisted loops). */
  toolCallInstanceId: string;
  messageId: string | null;
  tool: ToolName;
  args: Record<string, unknown>;
  status: ToolStatus;
  result: string | null;
  data: unknown | null;
  durationMs: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface MessageImage {
  /** Allowlisted media type: image/png, image/jpeg, image/webp, image/gif. */
  mediaType: string;
  /** Base64 image bytes (no data: prefix). */
  data: string;
}

/**
 * One streamed Anthropic thinking block, kept verbatim for protocol replay:
 * Anthropic requires thinking/redacted_thinking blocks back in their
 * original position when tool results follow, and any edit to the thinking
 * text invalidates its signature. `afterBlocks` counts the preceding
 * text/tool_use blocks in the streamed turn.
 */
export type ThinkingBlockRecord =
  | {
      type: 'thinking';
      thinking: string;
      signature: string;
      afterBlocks: number;
      /** Internal only: hash of the request prefix that produced this block. */
      prefixHash?: string;
    }
  | {
      type: 'redacted_thinking';
      data: string;
      afterBlocks: number;
      /** Internal only: hash of the request prefix that produced this block. */
      prefixHash?: string;
    };

/**
 * One completed OpenAI Responses output item (reasoning, function_call, or
 * message), kept verbatim so later stateless requests can replay it ahead
 * of its function_call_output. Opaque provider state; never client-facing.
 */
export type ResponsesOutputItemRecord = Record<string, unknown>;

export interface MessageMeta {
  usage?: TokenUsage;
  durationMs?: number;
  error?: string;
  model?: string;
  /** Images attached to a user message (vision input). */
  images?: MessageImage[];
  /**
   * Redacted provider reasoning text persisted for protocol replay (for
   * example DeepSeek `reasoning_content` after a tool call). Server-side
   * history rebuilds restore it; client serializations strip it.
   */
  reasoningContent?: string;
  /** Anthropic thinking blocks persisted verbatim (signed); server-side replay only. */
  thinkingBlocks?: ThinkingBlockRecord[];
  /** Completed Responses output items persisted verbatim; server-side replay only. */
  responsesOutput?: ResponsesOutputItemRecord[];
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  meta: MessageMeta;
  createdAt: string;
  toolCalls: ToolCallRecord[];
}

export interface SessionSummary {
  id: string;
  title: string;
  status: SessionStatus;
  model: string;
  providerId: string;
  permissionMode: PermissionMode;
  /** Owning project id, or null for a scratch session in the managed workspaces root. */
  projectId?: string | null;
  /**
   * Workspace folder snapshot: the project folder at creation (updated when
   * the project folder changes, kept when the project is unregistered so the
   * session stays usable), or null for scratch sessions resolved under the
   * managed root by session id.
   */
  workspacePath?: string | null;
  /**
   * Persistent ownership: `scratch` is a Forge-managed workspaces/<id>
   * directory; `project` is a user folder snapshot that stays protected even
   * after unregistering the project detaches the session.
   */
  workspaceKind?: 'scratch' | 'project';
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  stats: RunStats;
}

export interface ProjectRecord {
  id: string;
  name: string;
  /** Canonical real path of the project folder. */
  path: string;
  pinned: boolean;
  archived: boolean;
  sessionCount: number;
  createdAt: string;
  updatedAt: string;
}

/** Server-side app defaults persisted by Settings. Null means unset (env/code fallback). */
export interface AppSettings {
  defaultProviderId: string | null;
  defaultModel: string | null;
  defaultPermissionMode: PermissionMode | null;
  lastProjectId: string | null;
}

export interface SessionDetail extends SessionSummary {
  systemPrompt: string | null;
  todos: TodoItem[];
  messages: ChatMessage[];
}

export interface ApprovalRequest {
  callId: string;
  /** Server-minted id scoping this interaction; required on resolution POSTs. */
  interactionId: string;
  /** Durable tool-call instance this request belongs to. */
  toolCallInstanceId: string;
  tool: ToolName;
  args: Record<string, unknown>;
  reason: string;
  createdAt: string;
  /**
   * Server-only original arguments for "always allow" rule proposal.
   * `args` above is the redacted copy shown to clients; this field is
   * stripped from every client serialization (events and pending lists).
   */
  ruleArgs?: Record<string, unknown>;
}

export interface QuestionRequest {
  callId: string;
  /** Server-minted id scoping this interaction; required on resolution POSTs. */
  interactionId: string;
  /** Durable tool-call instance this request belongs to. */
  toolCallInstanceId: string;
  question: string;
  options?: string[];
  /** Stable opaque ids parallel to `options`, for redacted-label round trips. */
  optionIds?: string[];
  createdAt: string;
}
