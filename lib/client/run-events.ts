import type { AgentEvent } from '@/lib/agent/types';
import type {
  ApprovalRequest,
  ChatMessage,
  QuestionRequest,
  TodoItem,
  ToolCallRecord,
} from '@/lib/types';
import { localId } from './hooks';
import { IDLE_RUN, type RunState } from './types';
import { nowIso, patchMessage, patchToolCall } from './transcript';

export interface RunUiState {
  messages: ChatMessage[];
  run: RunState;
  streamingId: string | null;
  approvals: Record<string, ApprovalRequest>;
  questions: Record<string, QuestionRequest>;
  todos: TodoItem[];
  subagentLogs: Record<string, string[]>;
  workspaceVersion: number;
}

export const INITIAL_RUN_UI: RunUiState = {
  messages: [],
  run: IDLE_RUN,
  streamingId: null,
  approvals: {},
  questions: {},
  todos: [],
  subagentLogs: {},
  workspaceVersion: 0,
};

/** Pure transcript/state transition for one agent SSE event. */
export function applyRunEvent(state: RunUiState, event: AgentEvent): RunUiState {
  switch (event.type) {
    case 'run_started':
      return { ...state, run: { ...IDLE_RUN, status: 'running' } };
    case 'turn_started':
      return { ...state, run: { ...state.run, turn: event.turn, maxTurns: event.maxTurns } };
    case 'assistant_start':
      return {
        ...state,
        messages: [
          ...state.messages,
          {
            id: event.messageId,
            sessionId: '',
            role: 'assistant',
            content: '',
            meta: {},
            createdAt: nowIso(),
            toolCalls: [],
          },
        ],
        streamingId: event.messageId,
      };
    case 'text_delta':
      return {
        ...state,
        messages: patchMessage(state.messages, event.messageId, (message) => ({
          ...message,
          content: message.content + event.delta,
        })),
      };
    case 'assistant_end':
      return {
        ...state,
        messages: patchMessage(state.messages, event.messageId, (message) => ({
          ...message,
          content: event.content,
          meta: { ...message.meta, usage: event.usage },
        })),
      };
    case 'tool_call': {
      const timestamp = nowIso();
      const newCall: ToolCallRecord = {
        id: event.callId,
        messageId: event.messageId,
        tool: event.tool,
        args: event.args,
        status: 'running',
        result: null,
        data: null,
        durationMs: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      return {
        ...state,
        messages: patchMessage(state.messages, event.messageId, (message) => ({
          ...message,
          toolCalls: [...message.toolCalls, newCall],
        })),
      };
    }
    case 'tool_result':
      return {
        ...state,
        messages: patchToolCall(state.messages, event.callId, (call) => ({
          ...call,
          status: event.status,
          result: event.output,
          data: event.data ?? null,
          durationMs: event.durationMs,
          updatedAt: nowIso(),
        })),
        run: { ...state.run, toolCalls: state.run.toolCalls + 1 },
        workspaceVersion: state.workspaceVersion + 1,
      };
    case 'approval_required':
      return {
        ...state,
        approvals: {
          ...state.approvals,
          [event.callId]: {
            callId: event.callId,
            tool: event.tool,
            args: event.args,
            reason: event.reason,
            createdAt: nowIso(),
          },
        },
        messages: patchToolCall(state.messages, event.callId, (call) => ({
          ...call,
          status: 'awaiting_approval',
          updatedAt: nowIso(),
        })),
      };
    case 'approval_resolved': {
      const approvals = { ...state.approvals };
      delete approvals[event.callId];
      return { ...state, approvals };
    }
    case 'user_message': {
      // Replaces the optimistic local copy of a steering message when the
      // persisted version arrives; background-subagent results append.
      const messageId = event.messageId ?? localId();
      const message: ChatMessage = {
        id: messageId,
        sessionId: '',
        role: 'user',
        content: event.content,
        meta: {},
        createdAt: nowIso(),
        toolCalls: [],
      };
      const localIndex = state.messages.findIndex(
        (item) =>
          item.id.startsWith('local-') && item.role === 'user' && item.content === event.content,
      );
      const messages =
        localIndex >= 0
          ? state.messages.map((item, index) => (index === localIndex ? message : item))
          : [...state.messages, message];
      return { ...state, messages };
    }
    case 'config_warning':
      // The shell shows a toast; no transcript change.
      return state;
    case 'question':
      return {
        ...state,
        questions: {
          ...state.questions,
          [event.callId]: {
            callId: event.callId,
            question: event.question,
            options: event.options,
            createdAt: nowIso(),
          },
        },
        messages: patchToolCall(state.messages, event.callId, (call) => ({
          ...call,
          status: 'waiting',
          updatedAt: nowIso(),
        })),
      };
    case 'question_answered': {
      const questions = { ...state.questions };
      delete questions[event.callId];
      return { ...state, questions };
    }
    case 'todo_update':
      return { ...state, todos: event.todos };
    case 'usage':
      return { ...state, run: { ...state.run, usage: event.cumulative } };
    case 'compaction':
      return { ...state, run: { ...state.run, compaction: event.summary } };
    case 'subagent_log':
      return {
        ...state,
        subagentLogs: {
          ...state.subagentLogs,
          [event.callId]: [...(state.subagentLogs[event.callId] ?? []), event.message],
        },
      };
    case 'run_completed': {
      const status: RunState['status'] =
        event.status === 'aborted' ? 'aborted' : event.status === 'error' ? 'error' : 'completed';
      return {
        ...state,
        run: {
          ...state.run,
          status,
          toolCalls: event.stats.toolCalls,
          usage: event.stats.usage,
          error:
            event.status === 'max_turns'
              ? 'The run stopped after reaching the maximum number of turns.'
              : event.error,
        },
        streamingId: null,
      };
    }
    case 'error':
      return {
        ...state,
        run: {
          ...state.run,
          error: event.message,
          status: event.fatal ? 'error' : state.run.status,
        },
      };
    default:
      return state;
  }
}
