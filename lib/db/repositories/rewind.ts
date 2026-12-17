import type { DatabaseSync } from 'node:sqlite';

/**
 * Deletes every message after (exclusive) the given one, along with their
 * tool calls and snapshots, in one transaction. Returns removed counts.
 */
export function truncateMessagesFrom(
  db: DatabaseSync,
  sessionId: string,
  messageId: string,
): { messages: number; toolCalls: number; snapshots: number } {
  db.exec('BEGIN IMMEDIATE');
  try {
    const anchor = db
      .prepare('SELECT rowid FROM messages WHERE id = ? AND session_id = ?')
      .get(messageId, sessionId) as unknown as { rowid: number } | undefined;
    if (!anchor) {
      db.exec('COMMIT');
      return { messages: 0, toolCalls: 0, snapshots: 0 };
    }
    // Orphan tool calls (message_id IS NULL) have no owning message to
    // survive the cut, so a rewind drops them with the truncated region
    // instead of letting them reattach to the anchor on the next read.
    const removedTools = db
      .prepare(
        `DELETE FROM tool_calls WHERE session_id = ? AND (
           message_id IN (
             SELECT id FROM messages WHERE session_id = ? AND rowid > ?
           ) OR message_id IS NULL
         )`,
      )
      .run(sessionId, sessionId, anchor.rowid);
    const removedSnapshots = db
      .prepare(
        `DELETE FROM snapshots WHERE session_id = ? AND message_id IN (
           SELECT id FROM messages WHERE session_id = ? AND rowid > ?
         )`,
      )
      .run(sessionId, sessionId, anchor.rowid);
    const removedMessages = db
      .prepare('DELETE FROM messages WHERE session_id = ? AND rowid > ?')
      .run(sessionId, anchor.rowid);
    db.exec('COMMIT');
    return {
      messages: Number(removedMessages.changes),
      toolCalls: Number(removedTools.changes),
      snapshots: Number(removedSnapshots.changes),
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
