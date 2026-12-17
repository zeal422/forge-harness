import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChatMessage, MessageMeta } from '../../types';
import { mapMessage, now, parseJson } from '../mappers';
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
    db.prepare(
      'INSERT INTO messages (id, session_id, role, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, sessionId, role, content, JSON.stringify(meta), timestamp);
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(timestamp, sessionId);

    if (role === 'user') {
      const session = db
        .prepare('SELECT title FROM sessions WHERE id = ?')
        .get(sessionId) as unknown as { title: string } | undefined;
      if (session && (session.title === 'New session' || session.title.trim() === '')) {
        const derived = content.replace(/\s+/g, ' ').trim().slice(0, 64);
        if (derived) {
          db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(derived, sessionId);
        }
      }
    }
    if (ownTransaction) db.exec('COMMIT');
  } catch (error) {
    // Roll back only a still-active owned transaction, and never let a
    // cleanup failure replace the original write error.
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
  db.prepare('UPDATE messages SET content = ?, meta_json = ? WHERE id = ?').run(
    content,
    JSON.stringify(meta),
    id,
  );
  return { ...mapMessage(row, []), content, meta };
}
