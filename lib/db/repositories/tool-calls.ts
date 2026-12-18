import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ToolCallRecord } from '../../types';
import { mapToolCall, now } from '../mappers';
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
  const insert = db.prepare(
    `INSERT INTO tool_calls (id, session_id, message_id, tool, args_json, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  );
  let id = requestedId;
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
  return {
    id,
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
  db.prepare(
    `UPDATE tool_calls SET status = ?, args_json = ?, result_json = ?, data_json = ?, duration_ms = ?, message_id = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    patch.status ?? row.status,
    patch.args === undefined ? row.args_json : JSON.stringify(patch.args),
    patch.result === undefined ? row.result_json : patch.result,
    patch.data === undefined
      ? row.data_json
      : patch.data === null
        ? null
        : JSON.stringify(patch.data),
    patch.durationMs === undefined ? row.duration_ms : patch.durationMs,
    patch.messageId === undefined ? row.message_id : patch.messageId,
    now(),
    id,
  );
  const updated = db.prepare('SELECT * FROM tool_calls WHERE id = ?').get(id) as unknown as
    ToolRow | undefined;
  return updated ? mapToolCall(updated) : null;
}

export function getToolCall(db: DatabaseSync, id: string): ToolCallRecord | null {
  const row = db.prepare('SELECT * FROM tool_calls WHERE id = ?').get(id) as unknown as
    ToolRow | undefined;
  return row ? mapToolCall(row) : null;
}
