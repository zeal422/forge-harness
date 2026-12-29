import type { AgentEvent } from '@/lib/agent/types';
import {
  isCredentialPath,
  maskUrlPasswords,
  redactDeep,
  redactText,
  setOwnEntry,
} from '@/lib/security/redact-shapes';
import { redactIncompleteCredentialTail } from '@/lib/security/redact-incomplete-tail';

/**
 * Withheld raw text_delta buffers per messageId. Never part of RunUiState
 * and never rendered: materialization happens only at assistant_end or a
 * terminal flush, after whole-content shape redaction plus the tail guard.
 */
export interface StreamIntakeState {
  buffers: Map<string, string>;
  append(messageId: string, delta: string): void;
  discard(messageId: string): void;
  clear(): void;
}

export function createStreamIntakeState(): StreamIntakeState {
  const buffers = new Map<string, string>();
  return {
    buffers,
    append: (messageId, delta) => {
      buffers.set(messageId, (buffers.get(messageId) ?? '') + delta);
    },
    discard: (messageId) => {
      buffers.delete(messageId);
    },
    clear: () => {
      buffers.clear();
    },
  };
}

function shapeText(text: string): string {
  return redactText(text, { secrets: [] });
}

function shapeTail(text: string): string {
  return redactIncompleteCredentialTail(shapeText(text));
}

function maskUrlPasswordsDeepClient(value: unknown): unknown {
  if (typeof value === 'string') return maskUrlPasswords(value);
  if (Array.isArray(value)) return value.map((item) => maskUrlPasswordsDeepClient(item));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      setOwnEntry(result, key, maskUrlPasswordsDeepClient(item));
    }
    return result;
  }
  return value;
}

function argsCredential(args: Record<string, unknown>): boolean {
  const path = args.path;
  const filePath = args.file_path;
  return (
    (typeof path === 'string' && isCredentialPath(path)) ||
    (typeof filePath === 'string' && isCredentialPath(filePath))
  );
}

/** Mirrors the server arguments-string rule for assistant_end tool calls. */
function sanitizeArgumentsString(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      return JSON.stringify(
        redactDeep(record, { secrets: [], maskAllAssignments: argsCredential(record) }),
      );
    }
    return '[redacted] malformed tool arguments omitted';
  } catch {
    return '[redacted] malformed tool arguments omitted';
  }
}

/**
 * Credential-path context for a tool_result derives only from event.data
 * path fields: SSE tool_result carries output/data but never the original
 * tool arguments, so the server remains authoritative for args context.
 */
function dataPathContext(data: unknown): { exempt: boolean; credential: boolean } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { exempt: false, credential: false };
  }
  const record = data as Record<string, unknown>;
  const present = [record.path, record.file_path].filter(
    (value): value is string => typeof value === 'string',
  );
  if (present.length === 0) return { exempt: false, credential: false };
  const credential = present.some((value) => isCredentialPath(value));
  return { exempt: !credential, credential };
}

/** Sanitizes buffered raw text for terminal materialization. */
export function sanitizeBufferedText(raw: string): string {
  return shapeTail(raw);
}

/**
 * Sanitizes one SSE event at stream intake. Structural identity fields are
 * copied byte-for-byte; only designated content fields pass through exactly
 * one shape redaction. text_delta frames are withheld in the intake state
 * and returned with an empty delta so no partial secret can render.
 */
export function sanitizeAgentEvent(event: AgentEvent, intake: StreamIntakeState): AgentEvent {
  switch (event.type) {
    case 'run_started':
      return { ...event, model: shapeText(event.model) };
    case 'config_warning':
      return { ...event, messages: event.messages.map(shapeText) };
    case 'turn_started':
    case 'assistant_start':
      return event;
    case 'text_delta':
      intake.append(event.messageId, event.delta);
      return { ...event, delta: '' };
    case 'assistant_end':
      intake.discard(event.messageId);
      return {
        ...event,
        content: shapeTail(event.content),
        toolCalls: event.toolCalls.map((call) => ({
          ...call,
          arguments: sanitizeArgumentsString(call.arguments),
        })),
      };
    case 'tool_call':
      return {
        ...event,
        args: redactDeep(event.args, {
          secrets: [],
          maskAllAssignments: argsCredential(event.args),
        }),
      };
    case 'tool_result': {
      const { exempt, credential } = dataPathContext(event.data);
      if (event.tool === 'read_file' && exempt) {
        return {
          ...event,
          output: maskUrlPasswords(event.output),
          data: maskUrlPasswordsDeepClient(event.data),
        };
      }
      return {
        ...event,
        output: redactText(event.output, { secrets: [], maskAllAssignments: credential }),
        data: redactDeep(event.data, { secrets: [], maskAllAssignments: credential }),
      };
    }
    case 'approval_required':
      return {
        ...event,
        args: redactDeep(event.args, {
          secrets: [],
          maskAllAssignments: argsCredential(event.args),
        }),
        reason: shapeText(event.reason),
      };
    case 'approval_resolved':
      return event;
    case 'question':
      return {
        ...event,
        question: shapeText(event.question),
        options: event.options?.map(shapeText),
      };
    case 'question_answered':
      return { ...event, answer: shapeText(event.answer) };
    case 'user_message':
      return { ...event, content: shapeText(event.content) };
    case 'todo_update':
      return {
        ...event,
        todos: event.todos.map((todo) => ({ ...todo, content: shapeText(todo.content) })),
      };
    case 'compaction':
      return { ...event, summary: shapeText(event.summary) };
    case 'usage':
      return event;
    case 'run_completed':
      return event.error !== undefined ? { ...event, error: shapeText(event.error) } : event;
    case 'error':
      return { ...event, message: shapeText(event.message) };
    case 'subagent_log':
      return { ...event, message: shapeText(event.message) };
    default:
      // Unknown future event types carry no designated content fields, but
      // their payloads must not pass the intake boundary raw: shape-redact
      // the whole value so credential-shaped values in unknown payloads
      // are masked before any later consumer sees them.
      return redactDeep(event, { secrets: [] });
  }
}
