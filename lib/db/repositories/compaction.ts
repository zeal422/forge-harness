import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { now } from '../mappers';

export interface CompactSessionResult {
  compacted: boolean;
  droppedMessages: number;
  droppedToolCalls: number;
  droppedSnapshots: number;
}

/**
 * Persists a compaction: drops every message except the first one and the
 * newest `keep`, stores `summary` in their place as a context-summary
 * message, and removes the dropped messages' tool calls and snapshots, all in
 * one transaction. Callers must ensure no run is active for the session.
 */
export function compactSession(
  db: DatabaseSync,
  sessionId: string,
  options: { keep: number; summary: string },
): CompactSessionResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = db
      .prepare('SELECT rowid, created_at FROM messages WHERE session_id = ? ORDER BY rowid ASC')
      .all(sessionId) as unknown as Array<{ rowid: number; created_at: string }>;
    // Keep the first message (the original prompt) and the newest `keep`.
    // keep: 0 keeps only the first message, so the tail may be empty.
    const cutIndex = Math.max(1, rows.length - Math.max(0, options.keep));
    if (rows.length <= 1 || cutIndex <= 1) {
      db.exec('COMMIT');
      return { compacted: false, droppedMessages: 0, droppedToolCalls: 0, droppedSnapshots: 0 };
    }
    const hasTail = cutIndex < rows.length;
    const upperBound = hasTail ? rows[cutIndex]!.rowid : rows[rows.length - 1]!.rowid + 1;
    const lastDroppedCreatedAt = rows[cutIndex - 1]!.created_at;
    const droppedToolCalls = db
      .prepare(
        `DELETE FROM tool_calls WHERE session_id = ? AND message_id IN (
           SELECT id FROM messages WHERE session_id = ? AND rowid > ? AND rowid < ?
         )`,
      )
      .run(sessionId, sessionId, rows[0]!.rowid, upperBound);
    const droppedSnapshots = db
      .prepare(
        `DELETE FROM snapshots WHERE session_id = ? AND message_id IN (
           SELECT id FROM messages WHERE session_id = ? AND rowid > ? AND rowid < ?
         )`,
      )
      .run(sessionId, sessionId, rows[0]!.rowid, upperBound);
    const droppedMessages = db
      .prepare('DELETE FROM messages WHERE session_id = ? AND rowid > ? AND rowid < ?')
      .run(sessionId, rows[0]!.rowid, upperBound);
    // Timestamp the summary inside the dropped window so its display time
    // reflects what it summarizes. Rapid appends can share a millisecond,
    // which leaves no room between the window and the kept tail; in that case
    // the tail moves 1ms forward so the summary sorts before it.
    let timestamp = lastDroppedCreatedAt;
    if (hasTail && timestamp >= rows[cutIndex]!.created_at) {
      timestamp = rows[cutIndex]!.created_at;
      db.prepare('UPDATE messages SET created_at = ? WHERE session_id = ? AND rowid >= ?').run(
        new Date(Date.parse(timestamp) + 1).toISOString(),
        sessionId,
        rows[cutIndex]!.rowid,
      );
    }
    db.prepare(
      'INSERT INTO messages (id, session_id, role, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(randomUUID(), sessionId, 'user', options.summary, '{}', timestamp);
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now(), sessionId);
    db.exec('COMMIT');
    return {
      compacted: true,
      droppedMessages: Number(droppedMessages.changes),
      droppedToolCalls: Number(droppedToolCalls.changes),
      droppedSnapshots: Number(droppedSnapshots.changes),
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
