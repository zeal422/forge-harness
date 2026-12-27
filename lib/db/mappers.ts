import type {
  AppSettings,
  ChatMessage,
  MessageMeta,
  PermissionMode,
  ProjectRecord,
  RunStats,
  SessionStatus,
  SessionSummary,
  TodoItem,
  ToolCallRecord,
  ToolName,
  ToolStatus,
} from '../types';
import { EMPTY_STATS } from '../types';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AppSettingsRow,
  MessageRow,
  PermissionRuleRow,
  ProjectRow,
  SessionRow,
  SnapshotRow,
  ToolRow,
  WorkspaceTrustRow,
} from './rows';
import type { SnapshotFileRecord } from './types';
import type { PermissionRuleRecord, SnapshotRecord } from './types';

export function now(): string {
  return new Date().toISOString();
}

/**
 * Strictly monotonic per-session updatedAt: advances past the persisted
 * previous value even under a frozen or backward-jumped clock, so equal
 * timestamps only ever denote the same snapshot.
 */
export function nextSessionUpdatedAt(previousTimestamp: string, current = now()): string {
  const previous = Date.parse(previousTimestamp);
  if (Number.isNaN(previous)) return current;
  return Date.parse(current) > previous ? current : new Date(previous + 1).toISOString();
}

/**
 * Best-effort rollback of a still-active transaction. Cleanup runs from
 * catch blocks that are about to rethrow the original write error, so a
 * ROLLBACK failure here must never replace that original error.
 */
export function rollbackQuietly(db: DatabaseSync): void {
  try {
    if (db.isTransaction) db.exec('ROLLBACK');
  } catch {
    // Preserve the original error the caller is about to throw.
  }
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
    projectId: row.project_id ?? null,
    workspacePath: row.workspace_path ?? null,
    workspaceKind: row.workspace_kind === 'project' ? 'project' : 'scratch',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messageCount: row.message_count!,
    stats: { ...EMPTY_STATS, ...parseJson<Partial<RunStats>>(row.stats_json, {}) },
  };
}

export function mapProject(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    pinned: row.pinned !== 0,
    archived: row.archived !== 0,
    sessionCount: row.session_count ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapAppSettings(
  row: AppSettingsRow | undefined,
): AppSettings & { updatedAt: string } {
  return {
    defaultProviderId: row?.default_provider_id ?? null,
    defaultModel: row?.default_model ?? null,
    defaultPermissionMode: (row?.default_permission_mode as PermissionMode | null) ?? null,
    lastProjectId: row?.last_project_id ?? null,
    updatedAt: row?.updated_at ?? '',
  };
}

export function mapToolCall(row: ToolRow): ToolCallRecord {
  return {
    id: row.id,
    toolCallInstanceId: row.id,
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
    effect: row.effect as 'allow' | 'ask' | 'deny',
    // Legacy rows written before schema v5 still say 'project'; migration
    // rewrites them, and the mapper normalizes defensively for any row
    // the migration has not seen yet.
    scope: (row.scope === 'project' ? 'global' : row.scope) as PermissionRuleRecord['scope'],
    sessionId: row.scope === 'session' ? row.session_id : null,
    workspacePath: row.scope === 'workspace' ? (row.workspace_path ?? null) : null,
    createdAt: row.created_at,
  };
}

export function mapWorkspaceTrust(row: WorkspaceTrustRow): { trusted: boolean; updatedAt: string } {
  return { trusted: row.trusted !== 0, updatedAt: row.updated_at };
}

export function mapSnapshot(row: SnapshotRow): SnapshotRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    messageId: row.message_id,
    files: parseJson<SnapshotFileRecord[]>(row.files_json, []),
    workspacePath: row.workspace_path ?? null,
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
