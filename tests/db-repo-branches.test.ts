import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '@/lib/db/schema';
import { createSession } from '@/lib/db/repositories/sessions';
import { appendMessage, updateMessage } from '@/lib/db/repositories/messages';
import { addToolCall, updateToolCall, getToolCall } from '@/lib/db/repositories/tool-calls';
import { createProject, deleteProject } from '@/lib/db/repositories/projects';
import { compactSession } from '@/lib/db/repositories/compaction';

let db: DatabaseSync;

function freshDb(): DatabaseSync {
  db = new DatabaseSync(':memory:');
  migrate(db);
  return db;
}

afterEach(() => {
  db?.close();
});

function circular(): Record<string, unknown> {
  const value: Record<string, unknown> = { name: 'loop' };
  value.self = value;
  return value;
}

describe('orphan repository writes without a parent session row', () => {
  it('appends a message for a missing session and still returns the record', () => {
    const raw = freshDb();
    raw.exec('PRAGMA foreign_keys = OFF');
    const message = appendMessage(raw, 'ghost-session', 'user', 'orphan hello');
    expect(message.sessionId).toBe('ghost-session');
    expect(message.content).toBe('orphan hello');
    const row = raw.prepare('SELECT content FROM messages WHERE id = ?').get(message.id) as {
      content: string;
    };
    expect(row.content).toBe('orphan hello');
  });

  it('adds a tool call for a missing session without touching any session row', () => {
    const raw = freshDb();
    raw.exec('PRAGMA foreign_keys = OFF');
    const record = addToolCall(raw, {
      sessionId: 'ghost-session',
      messageId: 'ghost-message',
      tool: 'bash',
      args: { command: 'ls' },
    });
    const row = raw.prepare('SELECT session_id FROM tool_calls WHERE id = ?').get(record.id) as {
      session_id: string;
    };
    expect(row.session_id).toBe('ghost-session');
    expect(getToolCall(raw, record.id)).toMatchObject({ tool: 'bash', status: 'running' });
  });
});

describe('repository rollback on serialization and trigger failures', () => {
  it('rolls back a message append whose meta cannot be serialized', () => {
    const raw = freshDb();
    const session = createSession(raw);
    expect(() => appendMessage(raw, session.id, 'user', 'hi', circular() as never)).toThrow(
      /circular|cyclic/i,
    );
    const count = raw.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number };
    expect(count.n).toBe(0);
    expect(raw.isTransaction).toBe(false);
  });

  it('rolls back a tool-call insert whose args cannot be serialized', () => {
    const raw = freshDb();
    const session = createSession(raw);
    const message = appendMessage(raw, session.id, 'user', 'prompt');
    expect(() =>
      addToolCall(raw, {
        sessionId: session.id,
        messageId: message.id,
        tool: 'bash',
        args: circular(),
      }),
    ).toThrow(/circular|cyclic/i);
    const count = raw.prepare('SELECT COUNT(*) AS n FROM tool_calls').get() as { n: number };
    expect(count.n).toBe(0);
    expect(raw.isTransaction).toBe(false);
  });

  it('rolls back a tool-call update whose args cannot be serialized', () => {
    const raw = freshDb();
    const session = createSession(raw);
    const message = appendMessage(raw, session.id, 'user', 'prompt');
    const record = addToolCall(raw, {
      sessionId: session.id,
      messageId: message.id,
      tool: 'bash',
      args: { command: 'ls' },
    });
    expect(() => updateToolCall(raw, record.id, { args: circular() })).toThrow(/circular|cyclic/i);
    expect(getToolCall(raw, record.id)).toMatchObject({ args: { command: 'ls' } });
    expect(raw.isTransaction).toBe(false);
  });

  it('rolls back a message update when the session touch aborts', () => {
    const raw = freshDb();
    const session = createSession(raw);
    const message = appendMessage(raw, session.id, 'user', 'before');
    raw.exec(
      `CREATE TRIGGER fail_session_touch BEFORE UPDATE ON sessions
       BEGIN SELECT RAISE(ABORT, 'session touch boom'); END;`,
    );
    expect(() => updateMessage(raw, message.id, { content: 'after' })).toThrow(
      /session touch boom/,
    );
    const row = raw.prepare('SELECT content FROM messages WHERE id = ?').get(message.id) as {
      content: string;
    };
    expect(row.content).toBe('before');
    expect(raw.isTransaction).toBe(false);
  });

  it('rolls back a compaction when a message delete aborts, keeping every row', () => {
    const raw = freshDb();
    const session = createSession(raw);
    appendMessage(raw, session.id, 'user', 'first');
    for (let i = 0; i < 5; i += 1) appendMessage(raw, session.id, 'user', `m${i}`);
    raw.exec(
      `CREATE TRIGGER fail_message_delete BEFORE DELETE ON messages
       BEGIN SELECT RAISE(ABORT, 'delete boom'); END;`,
    );
    expect(() => compactSession(raw, session.id, { keep: 2, summary: 'summary' })).toThrow(
      /delete boom/,
    );
    const count = raw.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number };
    expect(count.n).toBe(6);
    expect(raw.isTransaction).toBe(false);
  });

  it('returns null when the updated tool-call row vanishes before the re-read', () => {
    const raw = freshDb();
    const session = createSession(raw);
    const message = appendMessage(raw, session.id, 'user', 'prompt');
    const record = addToolCall(raw, {
      sessionId: session.id,
      messageId: message.id,
      tool: 'bash',
      args: { command: 'ls' },
    });
    raw.exec(
      `CREATE TRIGGER vanish_tool_call AFTER UPDATE ON tool_calls
       BEGIN DELETE FROM tool_calls WHERE id = NEW.id; END;`,
    );
    expect(updateToolCall(raw, record.id, { status: 'success', result: 'done' })).toBeNull();
    expect(getToolCall(raw, record.id)).toBeNull();
  });
});

describe('project deletion without an app_settings table', () => {
  it('deletes the project and unlinks its sessions when the settings table is absent', () => {
    const raw = freshDb();
    const project = createProject(raw, { name: 'P', path: '/tmp/forge-p' });
    const session = createSession(raw, { projectId: project.id, workspacePath: '/tmp/forge-p' });
    raw.exec('DROP TABLE app_settings');
    expect(deleteProject(raw, project.id)).toBe(true);
    const row = raw
      .prepare('SELECT project_id, workspace_path FROM sessions WHERE id = ?')
      .get(session.id) as { project_id: string | null; workspace_path: string };
    expect(row.project_id).toBeNull();
    expect(row.workspace_path).toBe('/tmp/forge-p');
  });
});

describe('nested transaction ownership and catalog fallbacks', () => {
  it('falls back to the first catalog preset for an unknown provider id', () => {
    const raw = freshDb();
    const created = createSession(raw, { providerId: 'no-such-provider' });
    // The stored id is kept as given; the fallback supplies the default model.
    expect(created.providerId).toBe('no-such-provider');
    expect(created.model).toBe('gpt-6.2-sol');
  });

  it('counts a null session_count as zero in project mapping', async () => {
    freshDb();
    const { mapProject } = await import('@/lib/db/mappers');
    const project = mapProject({
      id: 'p1',
      name: 'P',
      path: '/tmp/p',
      pinned: 0,
      archived: 1,
      session_count: null,
      created_at: 't',
      updated_at: 't',
    } as never);
    expect(project.sessionCount).toBe(0);
    expect(project.archived).toBe(true);
  });

  it('refuses a compaction whose clamped boundary tail does not match', () => {
    const raw = freshDb();
    const session = createSession(raw);
    appendMessage(raw, session.id, 'user', 'first');
    for (let i = 0; i < 4; i += 1) appendMessage(raw, session.id, 'user', `m${i}`);
    const result = compactSession(raw, session.id, {
      keep: 1,
      summary: 'summary',
      cutIndex: 99,
      expectedTailId: 'some-other-message',
    });
    expect(result).toMatchObject({ compacted: false, stale: true });
    const count = raw.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number };
    expect(count.n).toBe(5);
  });

  it('leaves the caller transaction active when a nested append fails', () => {
    const raw = freshDb();
    const session = createSession(raw);
    raw.exec('BEGIN IMMEDIATE');
    expect(() => appendMessage(raw, session.id, 'user', 'hi', circular() as never)).toThrow(
      /circular|cyclic/i,
    );
    expect(raw.isTransaction).toBe(true);
    raw.exec('ROLLBACK');
    const count = raw.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number };
    expect(count.n).toBe(0);
  });

  it('leaves the caller transaction active when a nested tool-call write fails', () => {
    const raw = freshDb();
    const session = createSession(raw);
    const message = appendMessage(raw, session.id, 'user', 'prompt');
    const record = addToolCall(raw, {
      sessionId: session.id,
      messageId: message.id,
      tool: 'bash',
      args: { command: 'ls' },
    });
    raw.exec('BEGIN IMMEDIATE');
    expect(() =>
      addToolCall(raw, {
        sessionId: session.id,
        messageId: message.id,
        tool: 'bash',
        args: circular(),
      }),
    ).toThrow(/circular|cyclic/i);
    expect(raw.isTransaction).toBe(true);
    expect(() => updateToolCall(raw, record.id, { args: circular() })).toThrow(/circular|cyclic/i);
    expect(raw.isTransaction).toBe(true);
    raw.exec('ROLLBACK');
    expect(getToolCall(raw, record.id)).toMatchObject({ args: { command: 'ls' } });
  });

  it('leaves the caller transaction active when a nested message update aborts', () => {
    const raw = freshDb();
    const session = createSession(raw);
    const message = appendMessage(raw, session.id, 'user', 'before');
    raw.exec(
      `CREATE TRIGGER fail_session_touch_nested BEFORE UPDATE ON sessions
       BEGIN SELECT RAISE(ABORT, 'nested touch boom'); END;`,
    );
    raw.exec('BEGIN IMMEDIATE');
    expect(() => updateMessage(raw, message.id, { content: 'after' })).toThrow(/nested touch boom/);
    expect(raw.isTransaction).toBe(true);
    raw.exec('ROLLBACK');
    const row = raw.prepare('SELECT content FROM messages WHERE id = ?').get(message.id) as {
      content: string;
    };
    expect(row.content).toBe('before');
  });
});

describe('snapshot recording inside a caller transaction', () => {
  it('does not roll back the caller transaction when its own write fails', async () => {
    const { addSnapshot } = await import('@/lib/db/repositories/snapshots');
    const raw = freshDb();
    const session = createSession(raw);
    raw.exec('BEGIN IMMEDIATE');
    expect(() =>
      addSnapshot(raw, {
        sessionId: session.id,
        messageId: 'm1',
        files: circular() as never,
      }),
    ).toThrow(/circular|cyclic/i);
    expect(raw.isTransaction).toBe(true);
    raw.exec('ROLLBACK');
    const count = raw.prepare('SELECT COUNT(*) AS n FROM snapshots').get() as { n: number };
    expect(count.n).toBe(0);
  });
});
