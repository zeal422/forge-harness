import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { RunStats, SessionDetail, SessionSummary, TodoItem } from '../../types';
import { EMPTY_STATS } from '../../types';
import { mapMessage, mapSession, mapToolCall, mapTodos, now, parseJson } from '../mappers';
import type { MessageRow, SessionRow, ToolRow } from '../rows';
import type { CreateSessionInput, UpdateSessionInput } from '../types';

const SESSION_WITH_COUNT = `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count`;

export function createSession(db: DatabaseSync, input: CreateSessionInput = {}): SessionDetail {
  const id = randomUUID();
  const timestamp = now();
  const title = input.title?.trim() || 'New session';
  db.prepare(
    `INSERT INTO sessions (id, title, status, model, provider_id, permission_mode, system_prompt, todos_json, stats_json, created_at, updated_at)
     VALUES (?, ?, 'idle', ?, ?, ?, ?, '[]', '{}', ?, ?)`,
  ).run(
    id,
    title,
    input.model ?? 'glm-4-plus',
    input.providerId ?? 'zai',
    input.permissionMode ?? 'default',
    input.systemPrompt ?? null,
    timestamp,
    timestamp,
  );
  return getSession(db, id)!;
}

export function listSessions(db: DatabaseSync, limit = 200): SessionSummary[] {
  // SQLite treats a negative LIMIT as unlimited and binds NaN as no
  // limit, so invalid caller values clamp to the default instead of
  // silently returning the whole table.
  const safeLimit = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 200;
  const rows = db
    .prepare(
      `${SESSION_WITH_COUNT} FROM sessions s ORDER BY s.updated_at DESC, s.rowid DESC LIMIT ?`,
    )
    .all(safeLimit) as unknown as SessionRow[];
  return rows.map(mapSession);
}

export function getSession(db: DatabaseSync, id: string): SessionDetail | null {
  const row = db
    .prepare(`${SESSION_WITH_COUNT} FROM sessions s WHERE s.id = ?`)
    .get(id) as unknown as SessionRow | undefined;
  if (!row) return null;

  const toolRows = db
    .prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(id) as unknown as ToolRow[];
  const toolsByMessage = new Map<string, ReturnType<typeof mapToolCall>[]>();
  // Messages sort by created_at, rowid. compactSession backdates the summary
  // into the dropped window and bumps the kept tail when rapid appends share
  // a timestamp, so the summary always lands between the first message and
  // the kept tail.
  const messageRows = db
    .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(id) as unknown as MessageRow[];
  const orphanTools: ReturnType<typeof mapToolCall>[] = [];
  for (const toolRow of toolRows) {
    const record = mapToolCall(toolRow);
    if (record.messageId) {
      const list = toolsByMessage.get(record.messageId) ?? [];
      list.push(record);
      toolsByMessage.set(record.messageId, list);
    } else {
      orphanTools.push(record);
    }
  }

  const messages = messageRows.map((messageRow) =>
    mapMessage(messageRow, toolsByMessage.get(messageRow.id) ?? []),
  );
  // Tool calls recorded before their assistant message row was created (rare
  // crash window) attach to the last assistant message so history stays readable.
  // Orphans never attach to a user or system message: with no assistant
  // message to own them they stay unattached instead of resurfacing on
  // whatever message happens to be last.
  if (orphanTools.length > 0) {
    const lastAssistant = [...messages].reverse().find((message) => message.role === 'assistant');
    if (lastAssistant) {
      lastAssistant.toolCalls = [...lastAssistant.toolCalls, ...orphanTools];
    }
  }

  return {
    ...mapSession(row),
    systemPrompt: row.system_prompt,
    todos: mapTodos(row.todos_json),
    messages,
  };
}

export function updateSession(
  db: DatabaseSync,
  id: string,
  input: UpdateSessionInput,
): SessionDetail | null {
  const current = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as unknown as
    SessionRow | undefined;
  if (!current) return null;
  db.prepare(
    `UPDATE sessions SET title = ?, model = ?, provider_id = ?, permission_mode = ?, system_prompt = ?, status = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    input.title ?? current.title,
    input.model ?? current.model,
    input.providerId ?? current.provider_id,
    input.permissionMode ?? current.permission_mode,
    input.systemPrompt === undefined ? current.system_prompt : input.systemPrompt,
    input.status ?? current.status,
    now(),
    id,
  );
  return getSession(db, id);
}

/**
 * Atomically claims a session for a new run at the claim moment only:
 * the conditional update lands when no run is persisted. Returns false
 * when already claimed or the session is gone.
 */
export function claimSessionRun(
  db: DatabaseSync,
  id: string,
  input: UpdateSessionInput,
  owner: string,
): boolean {
  const current = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as unknown as
    SessionRow | undefined;
  if (!current) return false;
  const result = db
    .prepare(
      `UPDATE sessions SET model = ?, provider_id = ?, permission_mode = ?, system_prompt = ?, status = 'running', run_owner = ?, updated_at = ?
       WHERE id = ? AND status <> 'running'`,
    )
    .run(
      input.model ?? current.model,
      input.providerId ?? current.provider_id,
      input.permissionMode ?? current.permission_mode,
      input.systemPrompt === undefined ? current.system_prompt : input.systemPrompt,
      owner,
      now(),
      id,
    );
  return Number(result.changes) > 0;
}

/**
 * Releases a run claim only while the caller still owns it: a newer claim
 * that superseded this run keeps its status and owner untouched.
 */
export function releaseSessionRun(
  db: DatabaseSync,
  id: string,
  owner: string,
  status: 'idle' | 'error',
): boolean {
  const result = db
    .prepare(
      `UPDATE sessions SET status = ?, run_owner = NULL, updated_at = ?
       WHERE id = ? AND run_owner = ?`,
    )
    .run(status, now(), id, owner);
  return Number(result.changes) > 0;
}

/**
 * Marks a session error only when the row still matches the record the
 * caller observed, so reconciliation cannot overwrite a newer claim or
 * any intervening write.
 */
export function markSessionErrorIfUnchanged(
  db: DatabaseSync,
  id: string,
  observedUpdatedAt: string,
): boolean {
  const result = db
    .prepare(
      `UPDATE sessions SET status = 'error', run_owner = NULL, updated_at = ?
       WHERE id = ? AND status = 'running' AND updated_at = ?`,
    )
    .run(now(), id, observedUpdatedAt);
  return Number(result.changes) > 0;
}

export function deleteSession(db: DatabaseSync, id: string): boolean {
  // permission_rules predates the session foreign key on existing
  // databases, so session-scoped rules are removed explicitly in the
  // same transaction instead of orphaning them on the session row.
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM permission_rules WHERE session_id = ?').run(id);
    const result = db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    db.exec('COMMIT');
    return Number(result.changes) > 0;
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the original error below.
      }
    }
    throw error;
  }
}

export function setTodos(db: DatabaseSync, sessionId: string, todos: TodoItem[]): void {
  db.prepare('UPDATE sessions SET todos_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(todos),
    now(),
    sessionId,
  );
}

/** Read-modify-write under a transaction so a concurrent run cannot lose counters. */
export function mergeStats(db: DatabaseSync, sessionId: string, stats: Partial<RunStats>): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db
      .prepare('SELECT stats_json FROM sessions WHERE id = ?')
      .get(sessionId) as unknown as { stats_json: string } | undefined;
    if (!row) {
      // Nothing to merge; release the reserved transaction before leaving.
      db.exec('COMMIT');
      return;
    }
    const current = { ...EMPTY_STATS, ...parseJson<Partial<RunStats>>(row.stats_json, {}) };
    const next: RunStats = {
      promptTokens: current.promptTokens + (stats.promptTokens ?? 0),
      completionTokens: current.completionTokens + (stats.completionTokens ?? 0),
      totalTokens: current.totalTokens + (stats.totalTokens ?? 0),
      toolCalls: current.toolCalls + (stats.toolCalls ?? 0),
      turns: current.turns + (stats.turns ?? 0),
      durationMs: current.durationMs + (stats.durationMs ?? 0),
      costUsd: current.costUsd + (stats.costUsd ?? 0),
      // Identity fields describe the most recent run: a merge that carries
      // them replaces the old value; one that omits them keeps it.
      providerId: stats.providerId ?? current.providerId,
      model: stats.model ?? current.model,
    };
    db.prepare('UPDATE sessions SET stats_json = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(next),
      now(),
      sessionId,
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Marks mid-flight leftovers from a restart as interrupted. Unowned
 * `running` rows always clear; owned rows clear only past the 300s stale
 * window, so a crashed process's fresh claim clears at next send, not boot.
 */
export function cleanupStale(db: DatabaseSync): void {
  db.prepare(
    "UPDATE sessions SET status = 'error', run_owner = NULL WHERE status = 'running' AND run_owner IS NULL",
  ).run();
  const staleBefore = new Date(Date.now() - 300_000).toISOString();
  db.prepare(
    "UPDATE sessions SET status = 'error', run_owner = NULL WHERE status = 'running' AND updated_at < ?",
  ).run(staleBefore);
  db.prepare(
    `UPDATE tool_calls SET status = 'interrupted',
      result_json = COALESCE(result_json, 'Interrupted: the server restarted while this tool was running.'),
      updated_at = ?
     WHERE status IN ('running', 'awaiting_approval', 'waiting')`,
  ).run(now());
}
