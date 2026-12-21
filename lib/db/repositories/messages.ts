import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChatMessage, MessageMeta } from '../../types';
import { mapMessage, nextSessionUpdatedAt, now, parseJson, rollbackQuietly } from '../mappers';
import type { MessageRow } from '../rows';

export function appendMessage(
  db: DatabaseSync,
  sessionId: string,
  role: ChatMessage['role'],
  content = '',
  meta: MessageMeta = {},
): ChatMessage {
  const id = randomUUID();
  const timestamp = now();
  // One transaction: a crash between the insert and the session touch
  // would leave the row persisted but the session ordering/title stale.
  // Join a caller-owned transaction instead of nesting a BEGIN (whose
  // failure would otherwise mask the real error with a rollback).
  const ownTransaction = !db.isTransaction;
  if (ownTransaction) db.exec('BEGIN IMMEDIATE');
  try {
    const sessionBefore = db
      .prepare('SELECT title, updated_at FROM sessions WHERE id = ?')
      .get(sessionId) as unknown as { title: string; updated_at: string } | undefined;
    db.prepare(
      'INSERT INTO messages (id, session_id, role, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, sessionId, role, content, JSON.stringify(meta), timestamp);
    // The session timestamp advances monotonically from its persisted
    // value, never reusing an equal or older message timestamp.
    const sessionTimestamp = sessionBefore
      ? nextSessionUpdatedAt(sessionBefore.updated_at, timestamp)
      : timestamp;
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(sessionTimestamp, sessionId);

    if (role === 'user') {
      const session = sessionBefore;
      if (session && (session.title === 'New session' || session.title.trim() === '')) {
        const derived = content.replace(/\s+/g, ' ').trim().slice(0, 64);
        if (derived) {
          db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(derived, sessionId);
        }
      }
    }
    if (ownTransaction) db.exec('COMMIT');
  } catch (error) {
    // Roll back only a still-active owned transaction; the guarded
    // cleanup must never replace the original write error.
    if (ownTransaction) rollbackQuietly(db);
    throw error;
  }

  return {
    id,
    sessionId,
    role,
    content,
    meta,
    createdAt: timestamp,
    toolCalls: [],
  };
}

export function updateMessage(
  db: DatabaseSync,
  id: string,
  patch: { content?: string; meta?: MessageMeta },
): ChatMessage | null {
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as unknown as
    MessageRow | undefined;
  if (!row) return null;
  const content = patch.content ?? row.content;
  const meta = patch.meta ?? parseJson<MessageMeta>(row.meta_json, {});
  const changed = content !== row.content || JSON.stringify(meta) !== row.meta_json;
  const ownTransaction = changed && !db.isTransaction;
  if (ownTransaction) db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE messages SET content = ?, meta_json = ? WHERE id = ?').run(
      content,
      JSON.stringify(meta),
      id,
    );
    if (changed) {
      // Message edits advance the parent session monotonically so an
      // older detail snapshot cannot share its timestamp and win.
      const sessionRow = db
        .prepare('SELECT updated_at FROM sessions WHERE id = ?')
        .get(row.session_id) as unknown as { updated_at: string } | undefined;
      if (sessionRow) {
        db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(
          nextSessionUpdatedAt(sessionRow.updated_at),
          row.session_id,
        );
      }
    }
    if (ownTransaction) db.exec('COMMIT');
  } catch (error) {
    if (ownTransaction) rollbackQuietly(db);
    throw error;
  }
  return { ...mapMessage(row, []), content, meta };
}
