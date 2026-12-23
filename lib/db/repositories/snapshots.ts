import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { mapSnapshot, now } from '../mappers';
import type { SnapshotRow } from '../rows';
import type { AddSnapshotInput, SnapshotRecord } from '../types';

/** Keeps the undo history bounded: the newest 100 snapshots win. */
const SNAPSHOT_LIMIT = 100;

export function addSnapshot(db: DatabaseSync, input: AddSnapshotInput): SnapshotRecord {
  const id = randomUUID();
  const timestamp = now();
  // Insert and prune in one transaction so a crash cannot leave the
  // history over the bound (or pruned without the new row landing).
  // Joins a caller-owned transaction instead of nesting a BEGIN.
  const ownTransaction = !db.isTransaction;
  if (ownTransaction) db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      'INSERT INTO snapshots (id, session_id, message_id, files_json, workspace_path, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      id,
      input.sessionId,
      input.messageId,
      JSON.stringify(input.files),
      input.workspacePath ?? null,
      timestamp,
    );

    const stale = db
      .prepare(
        `SELECT id FROM snapshots WHERE session_id = ? ORDER BY rowid DESC LIMIT -1 OFFSET ${SNAPSHOT_LIMIT}`,
      )
      .all(input.sessionId) as unknown as Array<{ id: string }>;
    for (const row of stale) {
      db.prepare('DELETE FROM snapshots WHERE id = ?').run(row.id);
    }
    if (ownTransaction) db.exec('COMMIT');
  } catch (error) {
    if (ownTransaction && db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the original error below.
      }
    }
    throw error;
  }

  return {
    id,
    sessionId: input.sessionId,
    messageId: input.messageId,
    files: input.files,
    workspacePath: input.workspacePath ?? null,
    createdAt: timestamp,
  };
}

export function listSnapshots(db: DatabaseSync, sessionId: string): SnapshotRecord[] {
  const rows = db
    .prepare('SELECT * FROM snapshots WHERE session_id = ? ORDER BY rowid ASC')
    .all(sessionId) as unknown as SnapshotRow[];
  return rows.map(mapSnapshot);
}

/**
 * Snapshots recorded AFTER the given message (exclusive), in message order.
 * A rewind to that message replays this set in reverse.
 */
export function listSnapshotsAfter(
  db: DatabaseSync,
  sessionId: string,
  messageId: string,
): SnapshotRecord[] {
  const rows = db
    .prepare(
      `SELECT s.* FROM snapshots s
       JOIN messages m ON m.id = s.message_id
       WHERE s.session_id = ?
         AND m.rowid > (SELECT rowid FROM messages WHERE id = ? AND session_id = s.session_id)
       ORDER BY m.rowid ASC`,
    )
    .all(sessionId, messageId) as unknown as SnapshotRow[];
  return rows.map(mapSnapshot);
}
