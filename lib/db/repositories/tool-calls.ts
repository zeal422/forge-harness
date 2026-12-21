import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ToolCallRecord } from '../../types';
import { mapToolCall, nextSessionUpdatedAt, now, rollbackQuietly } from '../mappers';
import type { ToolRow } from '../rows';
import type { AddToolCallInput, UpdateToolCallInput } from '../types';

export function addToolCall(db: DatabaseSync, input: AddToolCallInput): ToolCallRecord {
  const requestedId = input.id || randomUUID();
  const timestamp = now();
  const status = input.status ?? 'running';
  // Some providers emit duplicate tool-call ids; the second insert must not
  // abort the run with a PRIMARY KEY constraint error. The duplicate gets
  // a suffixed row id of its own so its updates cannot overwrite the first
  // call's row, and the returned record always names the row just written.
  const ownTransaction = !db.isTransaction;
  if (ownTransaction) db.exec('BEGIN IMMEDIATE');
  let id = requestedId;
  try {
    const insert = db.prepare(
      `INSERT INTO tool_calls (id, session_id, message_id, tool, args_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
    );
    let inserted = insert.run(
      id,
      input.sessionId,
      input.messageId,
      input.tool,
      JSON.stringify(input.args ?? {}),
      status,
      timestamp,
      timestamp,
    );
    for (let attempt = 2; Number(inserted.changes) === 0; attempt += 1) {
      id = `${requestedId}#${attempt}`;
      inserted = insert.run(
        id,
        input.sessionId,
        input.messageId,
        input.tool,
        JSON.stringify(input.args ?? {}),
        status,
        timestamp,
        timestamp,
      );
    }
    // Tool-record writes advance the parent session monotonically in the
    // same transaction so detail snapshots order by the record change.
    const sessionRow = db
      .prepare('SELECT updated_at FROM sessions WHERE id = ?')
      .get(input.sessionId) as unknown as { updated_at: string } | undefined;
    if (sessionRow) {
      db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(
        nextSessionUpdatedAt(sessionRow.updated_at, timestamp),
        input.sessionId,
      );
    }
    if (ownTransaction) db.exec('COMMIT');
  } catch (error) {
    if (ownTransaction) rollbackQuietly(db);
    throw error;
  }
  return {
    id,
    toolCallInstanceId: id,
    messageId: input.messageId,
    tool: input.tool,
    args: input.args ?? {},
    status,
    result: null,
    data: null,
    durationMs: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function updateToolCall(
  db: DatabaseSync,
  id: string,
  patch: UpdateToolCallInput,
): ToolCallRecord | null {
  const row = db.prepare('SELECT * FROM tool_calls WHERE id = ?').get(id) as unknown as
    ToolRow | undefined;
  if (!row) return null;
  const nextArgs = patch.args === undefined ? row.args_json : JSON.stringify(patch.args);
  const nextData =
    patch.data === undefined
      ? row.data_json
      : patch.data === null
        ? null
        : JSON.stringify(patch.data);
  const changed =
    (patch.tool !== undefined && patch.tool !== row.tool) ||
    (patch.status !== undefined && patch.status !== row.status) ||
    nextArgs !== row.args_json ||
    (patch.result !== undefined && patch.result !== row.result_json) ||
    nextData !== row.data_json ||
    (patch.durationMs !== undefined && patch.durationMs !== row.duration_ms) ||
    (patch.messageId !== undefined && patch.messageId !== row.message_id);
  // A no-op patch rewrites nothing: neither the tool row nor the session
  // timestamp advances, matching the changed gate on the session touch.
  if (!changed) return mapToolCall(row);
  const ownTransaction = !db.isTransaction;
  if (ownTransaction) db.exec('BEGIN IMMEDIATE');
  try {
    // One clock read feeds both writes, as in addToolCall; the session
    // timestamp still steps strictly forward from its persisted value
    // when that read is not ahead of it.
    const timestamp = now();
    db.prepare(
      `UPDATE tool_calls SET status = ?, tool = ?, args_json = ?, result_json = ?, data_json = ?, duration_ms = ?, message_id = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      patch.status ?? row.status,
      patch.tool ?? row.tool,
      nextArgs,
      patch.result === undefined ? row.result_json : patch.result,
      nextData,
      patch.durationMs === undefined ? row.duration_ms : patch.durationMs,
      patch.messageId === undefined ? row.message_id : patch.messageId,
      timestamp,
      id,
    );
    const sessionRow = db
      .prepare('SELECT updated_at FROM sessions WHERE id = ?')
      .get(row.session_id) as unknown as { updated_at: string } | undefined;
    if (sessionRow) {
      db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(
        nextSessionUpdatedAt(sessionRow.updated_at, timestamp),
        row.session_id,
      );
    }
    if (ownTransaction) db.exec('COMMIT');
  } catch (error) {
    if (ownTransaction) rollbackQuietly(db);
    throw error;
  }
  const updated = db.prepare('SELECT * FROM tool_calls WHERE id = ?').get(id) as unknown as
    ToolRow | undefined;
  return updated ? mapToolCall(updated) : null;
}

export function getToolCall(db: DatabaseSync, id: string): ToolCallRecord | null {
  const row = db.prepare('SELECT * FROM tool_calls WHERE id = ?').get(id) as unknown as
    ToolRow | undefined;
  return row ? mapToolCall(row) : null;
}
