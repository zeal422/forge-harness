import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { nextSessionUpdatedAt } from '../mappers';

export interface CompactSessionResult {
  compacted: boolean;
  droppedMessages: number;
  droppedToolCalls: number;
  droppedSnapshots: number;
  /** The summarized snapshot no longer matches the rows; write refused. */
  stale?: boolean;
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
  options: { keep: number; summary: string; cutIndex?: number; expectedTailId?: string | null },
): CompactSessionResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    // Revalidated inside the transaction: a run that claimed the session
    // while summarization was pending must not lose its new messages to a
    // compaction snapshot taken before it started.
    const statusRow = db
      .prepare('SELECT status, updated_at FROM sessions WHERE id = ?')
      .get(sessionId) as { status: string; updated_at: string } | undefined;
    if (!statusRow) {
      // Deleted during summarization: missing, not a stale boundary.
      // The empty row set would otherwise mismatch expectedTailId
      // against null and misreport the refusal as changed.
      db.exec('COMMIT');
      return { compacted: false, droppedMessages: 0, droppedToolCalls: 0, droppedSnapshots: 0 };
    }
    if (statusRow.status === 'running') {
      db.exec('COMMIT');
      return { compacted: false, droppedMessages: 0, droppedToolCalls: 0, droppedSnapshots: 0 };
    }
    // Read in the same order getSession returns messages (created_at,
    // rowid): a prior compaction's summary carries a backdated timestamp
    // but the highest rowid, so rowid order and read order diverge after
    // the first compaction and every later cutIndex would land one row
    // off its summarized window.
    const rows = db
      .prepare(
        'SELECT rowid, id, created_at FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC',
      )
      .all(sessionId) as unknown as Array<{ rowid: number; id: string; created_at: string }>;
    // Keep the first message (the original prompt) and the newest `keep`.
    // keep: 0 keeps only the first message, so the tail may be empty.
    // Callers that already summarized a window in read order pass its
    // cutIndex so the persisted drop matches the summarized window exactly.
    // Non-finite window inputs refuse the write instead of flowing NaN
    // into the slice bounds below and crashing the transaction.
    if (
      !Number.isFinite(options.keep) ||
      (options.cutIndex !== undefined && !Number.isFinite(options.cutIndex))
    ) {
      db.exec('COMMIT');
      return { compacted: false, droppedMessages: 0, droppedToolCalls: 0, droppedSnapshots: 0 };
    }
    const computed = Math.max(1, rows.length - Math.max(0, Math.floor(options.keep)));
    const cutIndex = Math.min(rows.length, Math.max(1, Math.floor(options.cutIndex ?? computed)));
    // The boundary must still be the snapshot that was summarized: a
    // concurrent compaction, rewind, or append moved it, and clamping a
    // stale index would drop rows no summary covers. Refuse instead.
    if (options.expectedTailId !== undefined) {
      const actualTailId = cutIndex < rows.length ? rows[cutIndex]!.id : null;
      if (actualTailId !== options.expectedTailId) {
        db.exec('COMMIT');
        return {
          compacted: false,
          droppedMessages: 0,
          droppedToolCalls: 0,
          droppedSnapshots: 0,
          stale: true,
        };
      }
    }
    if (rows.length <= 1 || cutIndex <= 1) {
      db.exec('COMMIT');
      return { compacted: false, droppedMessages: 0, droppedToolCalls: 0, droppedSnapshots: 0 };
    }
    const hasTail = cutIndex < rows.length;
    const lastDroppedCreatedAt = rows[cutIndex - 1]!.created_at;
    // Delete by explicit ids from the read-order window: in rowid space
    // that window is not contiguous once a prior summary exists (its
    // rowid sits past the kept tail), so a rowid range would keep the old
    // summary and drop an unsummarized tail row instead.
    const droppedIds = rows.slice(1, cutIndex).map((row) => row.id);
    const deleteToolCalls = db.prepare(
      'DELETE FROM tool_calls WHERE session_id = ? AND message_id = ?',
    );
    const deleteSnapshots = db.prepare(
      'DELETE FROM snapshots WHERE session_id = ? AND message_id = ?',
    );
    const deleteMessage = db.prepare('DELETE FROM messages WHERE id = ?');
    let droppedToolCalls = 0;
    let droppedSnapshots = 0;
    let droppedMessages = 0;
    for (const id of droppedIds) {
      droppedToolCalls += Number(deleteToolCalls.run(sessionId, id).changes);
      droppedSnapshots += Number(deleteSnapshots.run(sessionId, id).changes);
      droppedMessages += Number(deleteMessage.run(id).changes);
    }
    // Orphan tool calls (message_id IS NULL) have no owning message in the
    // kept set, so compaction drops them with the summarized window
    // instead of letting them reattach to the summary or kept tail.
    droppedToolCalls += Number(
      db
        .prepare('DELETE FROM tool_calls WHERE session_id = ? AND message_id IS NULL')
        .run(sessionId).changes,
    );
    // Timestamp the summary inside the dropped window so its display time
    // reflects what it summarizes. Rapid appends can share a millisecond,
    // which leaves no room between the window and the kept tail; in that case
    // the tail moves 1ms forward so the summary sorts before it.
    let timestamp = lastDroppedCreatedAt;
    if (hasTail && timestamp >= rows[cutIndex]!.created_at) {
      timestamp = rows[cutIndex]!.created_at;
      const bumped = new Date(Date.parse(timestamp) + 1).toISOString();
      const bumpTail = db.prepare('UPDATE messages SET created_at = ? WHERE id = ?');
      for (const row of rows.slice(cutIndex)) bumpTail.run(bumped, row.id);
    }
    db.prepare(
      'INSERT INTO messages (id, session_id, role, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(randomUUID(), sessionId, 'user', options.summary, '{}', timestamp);
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(
      nextSessionUpdatedAt(statusRow.updated_at),
      sessionId,
    );
    db.exec('COMMIT');
    return {
      compacted: true,
      droppedMessages,
      droppedToolCalls,
      droppedSnapshots,
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
