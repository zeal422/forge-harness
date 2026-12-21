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
import { promptPersistedInSettled, promptShapeEquals } from './prompt-persistence';
import type { PromptEvidenceInput } from './prompt-persistence';
import {
  sanitizeAgentEvent,
  sanitizeBufferedText,
  type StreamIntakeState,
} from './run-event-redaction';

export {
  allocatePersistedCopies,
  countLocalPromptOccurrences,
  countPromptOccurrences,
  messageMatchesPrompt,
  pollingErrorPersisted,
  promptEvidenceAtSend,
  promptEvidenceAtSteer,
  promptFoundInTranscript,
  promptImageData,
  promptPersistedInSettled,
  promptShapeEquals,
  promptTextMatches,
} from './prompt-persistence';

export interface RunUiState {
  messages: ChatMessage[];
  run: RunState;
  streamingId: string | null;
  approvals: Record<string, ApprovalRequest>;
  questions: Record<string, QuestionRequest>;
  todos: TodoItem[];
  subagentLogs: Record<string, string[]>;
  /** Setup-phase logs (no tool instance); retained for state/reset completeness, never rendered per card. */
  setupLogs: string[];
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
  setupLogs: [],
  workspaceVersion: 0,
};

/** Pure transcript/state transition for one agent SSE event. */
export function applyRunEvent(state: RunUiState, event: AgentEvent): RunUiState {
  switch (event.type) {
    case 'run_started':
      return {
        ...state,
        run: {
          ...IDLE_RUN,
          status: 'running',
          errorAttempt: state.run.errorAttempt,
          pendingUserIndex: state.run.pendingUserIndex,
          pendingAnchorId: state.run.pendingAnchorId,
          pendingPriorOccurrences: state.run.pendingPriorOccurrences,
          pendingPriorEvidenceIds: state.run.pendingPriorEvidenceIds,
          pendingPriorServerOccurrences: state.run.pendingPriorServerOccurrences,
          pendingPriorLocalPrompts: state.run.pendingPriorLocalPrompts,
          submissionId: state.run.submissionId,
        },
      };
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
        toolCallInstanceId: event.toolCallInstanceId,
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
        messages: patchToolCall(state.messages, event.toolCallInstanceId, (call) => ({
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
          [event.toolCallInstanceId]: {
            callId: event.callId,
            interactionId: event.interactionId,
            toolCallInstanceId: event.toolCallInstanceId,
            tool: event.tool,
            args: event.args,
            reason: event.reason,
            createdAt: nowIso(),
          },
        },
        messages: patchToolCall(state.messages, event.toolCallInstanceId, (call) => ({
          ...call,
          status: 'awaiting_approval',
          updatedAt: nowIso(),
        })),
      };
    case 'approval_resolved': {
      const approvals = { ...state.approvals };
      if (approvals[event.toolCallInstanceId]?.interactionId === event.interactionId) {
        delete approvals[event.toolCallInstanceId];
      }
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
      // The event content already passed the sanitizing intake, so the
      // local copy matches by shape-normalized equality only (never the
      // persistence matcher's `[redacted]` wildcard, which an earlier
      // main prompt could steal). Steering optimistic copies carry a
      // `local-steer` id: prefer the first such match in queue order so
      // a main prompt with the same shape-redacted form is skipped, and
      // fall back to any local copy for unmarked fixtures.
      const shapeMatches = (item: ChatMessage): boolean =>
        item.id.startsWith('local-') &&
        item.role === 'user' &&
        promptShapeEquals(item.content, event.content);
      const steerIndex = state.messages.findIndex(
        (item) => shapeMatches(item) && item.id.startsWith('local-steer'),
      );
      const localIndex = steerIndex >= 0 ? steerIndex : state.messages.findIndex(shapeMatches);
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
          [event.toolCallInstanceId]: {
            callId: event.callId,
            interactionId: event.interactionId,
            toolCallInstanceId: event.toolCallInstanceId,
            question: event.question,
            options: event.options,
            optionIds: event.optionIds,
            createdAt: nowIso(),
          },
        },
        messages: patchToolCall(state.messages, event.toolCallInstanceId, (call) => ({
          ...call,
          status: 'waiting',
          updatedAt: nowIso(),
        })),
      };
    case 'question_answered': {
      const questions = { ...state.questions };
      if (questions[event.toolCallInstanceId]?.interactionId === event.interactionId) {
        delete questions[event.toolCallInstanceId];
      }
      return { ...state, questions };
    }
    case 'todo_update':
      return { ...state, todos: event.todos };
    case 'usage':
      return { ...state, run: { ...state.run, usage: event.cumulative } };
    case 'compaction':
      return { ...state, run: { ...state.run, compaction: event.summary } };
    case 'subagent_log':
      if (event.toolCallInstanceId !== undefined) {
        return {
          ...state,
          subagentLogs: {
            ...state.subagentLogs,
            [event.toolCallInstanceId]: [
              ...(state.subagentLogs[event.toolCallInstanceId] ?? []),
              event.message,
            ],
          },
        };
      }
      return { ...state, setupLogs: [...state.setupLogs, event.message] };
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
              : (event.error ?? (event.status === 'error' ? state.run.error : undefined)),
          errorAttempt:
            status === 'error' && state.run.status !== 'error'
              ? (state.run.errorAttempt ?? 0) + 1
              : state.run.errorAttempt,
          // Terminal: dismissal evidence (pending index, deferred verdict)
          // belongs to this settled run only and must not mark a later
          // stray poll active.
          pendingUserIndex: null,
          awaitingVerdict: false,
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
          errorAttempt: event.fatal ? (state.run.errorAttempt ?? 0) + 1 : state.run.errorAttempt,
        },
      };
    default:
      return state;
  }
}

/**
 * Submission persistence from settled evidence: a run_started or clean
 * completion proof wins; otherwise the settled transcript must contain
 * this submission's own prompt at or after its base index. Transcript
 * growth from later prompts alone never counts as this one's proof.
 */
export function submissionPersisted(
  started: boolean,
  completed: boolean,
  settledMessages: ChatMessage[] | null,
  baseCount: number,
  content: string,
  imageData: string[] = [],
  evidence?: PromptEvidenceInput,
): boolean {
  if (started || completed) return true;
  if (!settledMessages) return false;
  return promptPersistedInSettled({
    settledMessages,
    content,
    imageData,
    baseCount,
    ...evidence,
  });
}

/**
 * Records persistence proof for a stream event against the send sequence
 * that owns it: run_started proves the prompt persisted, a non-error
 * run_completed proves the run settled. Keyed by sequence so an older
 * finalizer cannot consume a newer send's proof.
 */
export interface RunProofMaps {
  seqs: Map<string, number>;
  /** Keys are `${sessionId}#${sendSeq}` so one send cannot overwrite another's proof. */
  started: Set<string>;
  completed: Set<string>;
}

function proofKey(sessionId: string, seq: number): string {
  return `${sessionId}#${seq}`;
}

export function emptyRunProofMaps(): RunProofMaps {
  return { seqs: new Map(), started: new Set(), completed: new Set() };
}

export function markRunProof(
  event: AgentEvent,
  proof: RunProofMaps,
  activeSessionId: string | null,
  expectedSeq?: number,
): void {
  if (event.type === 'run_started') {
    const seq = proof.seqs.get(event.sessionId);
    if (seq !== undefined && (expectedSeq === undefined || seq === expectedSeq)) {
      proof.started.add(proofKey(event.sessionId, seq));
    }
  }
  if (event.type === 'run_completed' && event.status !== 'error' && activeSessionId) {
    const seq = proof.seqs.get(activeSessionId);
    if (seq !== undefined && (expectedSeq === undefined || seq === expectedSeq)) {
      // An aborted completion proves persistence only when the prompt
      // was appended (run_started seen): an abort during setup emits
      // run_completed(aborted) with nothing persisted.
      if (event.status !== 'aborted' || proof.started.has(proofKey(activeSessionId, seq))) {
        proof.completed.add(proofKey(activeSessionId, seq));
      }
    }
  }
}

export function applyStreamEvent(
  event: AgentEvent,
  proof: RunProofMaps,
  activeSessionId: string | null,
  setUi: (updater: (previous: RunUiState) => RunUiState) => void,
  showToast: (message: string) => void,
  intake: StreamIntakeState,
  expectedSeq?: number,
): void {
  // One sanitizing intake before proof, toasts, and state: text_delta
  // frames withhold in the intake buffer and only materialize sanitized
  // at assistant_end or the terminal flush below.
  const sanitized = sanitizeAgentEvent(event, intake);
  markRunProof(sanitized, proof, activeSessionId, expectedSeq);
  if (sanitized.type === 'config_warning') {
    showToast(`forge.json: ${sanitized.messages.join(' · ')}`);
    return;
  }
  const terminal =
    sanitized.type === 'run_completed' || (sanitized.type === 'error' && sanitized.fatal === true);
  if (terminal && intake.buffers.size > 0) {
    const flushes = [...intake.buffers.entries()].map(([messageId, raw]) => ({
      messageId,
      content: sanitizeBufferedText(raw),
    }));
    intake.clear();
    setUi((previous) => {
      let messages = previous.messages;
      for (const flush of flushes) {
        messages = patchMessage(messages, flush.messageId, (message) => ({
          ...message,
          content: flush.content,
        }));
      }
      return messages === previous.messages ? previous : { ...previous, messages };
    });
  }
  setUi((previous) => applyRunEvent(previous, sanitized));
}

/** Reads and clears the proof entries owned by one send sequence. */
export function takeRunProof(
  proof: RunProofMaps,
  sessionId: string,
  seq: number,
): { started: boolean; completed: boolean } {
  const key = proofKey(sessionId, seq);
  const started = proof.started.delete(key);
  const completed = proof.completed.delete(key);
  return { started, completed };
}

/**
 * Error state for a send rejected before it could start a run. Carries no
 * verdict: the rejection settles its submission by id at the call site, and
 * an unkeyed false here could settle an older queued record instead.
 */
export function rejectedRunState(previous: RunUiState, message: string): RunUiState {
  return {
    ...previous,
    run: {
      ...previous.run,
      status: 'error',
      error: message,
      errorPersisted: undefined,
      errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
    },
  };
}
