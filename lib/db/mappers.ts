import type {
  ChatMessage,
  MessageMeta,
  PermissionMode,
  RunStats,
  SessionStatus,
  SessionSummary,
  TodoItem,
  ToolCallRecord,
  ToolName,
  ToolStatus,
} from '../types';
import { EMPTY_STATS } from '../types';
import type { MessageRow, PermissionRuleRow, SessionRow, SnapshotRow, ToolRow } from './rows';
import type { SnapshotFileRecord } from './types';
import type { PermissionRuleRecord, SnapshotRecord } from './types';

export function now(): string {
  return new Date().toISOString();
}

export function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function mapSession(row: SessionRow): SessionSummary {
  return {
    id: row.id,
    title: row.title,
    status: row.status as SessionStatus,
    model: row.model,
    providerId: row.provider_id,
    permissionMode: row.permission_mode as PermissionMode,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messageCount: row.message_count!,
    stats: { ...EMPTY_STATS, ...parseJson<Partial<RunStats>>(row.stats_json, {}) },
  };
}

export function mapToolCall(row: ToolRow): ToolCallRecord {
  return {
    id: row.id,
    messageId: row.message_id,
    tool: row.tool as ToolName,
    args: parseJson<Record<string, unknown>>(row.args_json, {}),
    status: row.status as ToolStatus,
    result: row.result_json,
    data: parseJson<unknown>(row.data_json, null),
    durationMs: row.duration_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapPermissionRule(row: PermissionRuleRow): PermissionRuleRecord {
  return {
    id: row.id,
    tool: row.tool,
    pattern: row.pattern,
    effect: row.effect as 'allow' | 'deny',
    scope: row.scope as 'session' | 'project',
    sessionId: row.session_id,
    createdAt: row.created_at,
  };
}

export function mapSnapshot(row: SnapshotRow): SnapshotRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    messageId: row.message_id,
    files: parseJson<SnapshotFileRecord[]>(row.files_json, []),
    createdAt: row.created_at,
  };
}

export function mapMessage(row: MessageRow, toolCalls: ToolCallRecord[]): ChatMessage {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role as ChatMessage['role'],
    content: row.content,
    meta: parseJson<MessageMeta>(row.meta_json, {}),
    createdAt: row.created_at,
    toolCalls,
  };
}

/** Parses the todos JSON column; kept here so every reader handles bad JSON alike. */
export function mapTodos(raw: string): TodoItem[] {
  return parseJson<TodoItem[]>(raw, []);
}
