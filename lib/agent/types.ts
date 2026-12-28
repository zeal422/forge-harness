import type {
  ResponsesOutputItemRecord,
  ThinkingBlockRecord,
  TokenUsage,
  TodoItem,
  ToolName,
  ToolRisk,
  ToolStatus,
} from '../types';

export interface ProviderToolCall {
  id: string;
  name: ToolName;
  arguments: string;
}

export interface ProviderTool {
  type: 'function';
  function: {
    name: ToolName;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface AgentImage {
  /** Allowlisted media type: image/png, image/jpeg, image/webp, image/gif. */
  mediaType: string;
  /** Base64 image bytes (no data: prefix). */
  data: string;
}

export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Images attached to a user message (vision input); ignored on other roles. */
  images?: AgentImage[];
  /**
   * Provider reasoning/thinking text for an assistant turn. Some endpoints
   * (DeepSeek) require it echoed verbatim on later requests after a tool
   * call; it is never rendered as visible assistant text.
   */
  reasoningContent?: string;
  /** Anthropic thinking blocks for this turn, replayed verbatim ahead of tool results. */
  thinkingBlocks?: ThinkingBlockRecord[];
  /** Completed Responses output items for this turn, replayed verbatim on later tool requests. */
  responsesOutput?: ResponsesOutputItemRecord[];
  toolCalls?: ProviderToolCall[];
  toolCallId?: string;
  name?: string;
}

export type LLMChunk =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'thinking_block'; block: ThinkingBlockRecord }
  | { type: 'responses_output'; item: ResponsesOutputItemRecord }
  | { type: 'tool_call'; call: ProviderToolCall }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: string };

export interface LLMRequest {
  model: string;
  messages: AgentMessage[];
  tools: ProviderTool[];
  signal: AbortSignal;
}

export interface LLMClient {
  stream(request: LLMRequest): AsyncGenerator<LLMChunk>;
}

export type AgentEvent =
  | {
      type: 'run_started';
      runId: string;
      sessionId: string;
      model: string;
      permissionMode: string;
    }
  | { type: 'config_warning'; messages: string[] }
  | { type: 'turn_started'; turn: number; maxTurns: number }
  | { type: 'assistant_start'; messageId: string; turn: number }
  | { type: 'text_delta'; messageId: string; delta: string }
  | {
      type: 'assistant_end';
      messageId: string;
      content: string;
      toolCalls: Array<{ id: string; name: string; arguments: string }>;
      usage?: TokenUsage;
    }
  | {
      type: 'tool_call';
      callId: string;
      toolCallInstanceId: string;
      messageId: string | null;
      tool: ToolName;
      args: Record<string, unknown>;
      risk: ToolRisk;
    }
  | {
      type: 'tool_result';
      callId: string;
      toolCallInstanceId: string;
      tool: ToolName;
      status: ToolStatus;
      output: string;
      data?: unknown;
      durationMs: number | null;
    }
  | {
      type: 'approval_required';
      callId: string;
      interactionId: string;
      toolCallInstanceId: string;
      tool: ToolName;
      args: Record<string, unknown>;
      reason: string;
    }
  | {
      type: 'approval_resolved';
      callId: string;
      interactionId: string;
      toolCallInstanceId: string;
      decision: 'allow' | 'deny';
    }
  | {
      type: 'question';
      callId: string;
      interactionId: string;
      toolCallInstanceId: string;
      question: string;
      options?: string[];
      optionIds?: string[];
    }
  | {
      type: 'question_answered';
      callId: string;
      interactionId: string;
      toolCallInstanceId: string;
      answer: string;
    }
  | {
      type: 'user_message';
      /** Persisted message id when the run records history; null otherwise. */
      messageId: string | null;
      content: string;
      /** True for injected background-subagent results. */
      synthetic?: boolean;
    }
  | { type: 'todo_update'; todos: TodoItem[] }
  | { type: 'compaction'; droppedMessages: number; summary: string }
  | { type: 'usage'; usage: TokenUsage; cumulative: TokenUsage }
  | {
      type: 'run_completed';
      status: 'completed' | 'aborted' | 'error' | 'max_turns';
      error?: string;
      stats: {
        usage: TokenUsage;
        toolCalls: number;
        turns: number;
        durationMs: number;
        costUsd: number;
      };
    }
  | { type: 'error'; message: string; fatal?: boolean }
  | {
      type: 'subagent_log';
      callId: string;
      /** Present on tool-emitted logs; setup logs omit it (no shared sentinel). */
      toolCallInstanceId?: string;
      message: string;
    };
