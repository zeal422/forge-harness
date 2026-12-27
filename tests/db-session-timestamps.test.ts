import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { HarnessStore } from '@/lib/db';
import { nextSessionUpdatedAt, rollbackQuietly } from '@/lib/db/mappers';
import { appendMessage } from '@/lib/db/repositories/messages';

const T0 = new Date('2026-01-01T00:00:00.000Z').getTime();

let store: HarnessStore;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  store = new HarnessStore(':memory:');
});

afterEach(() => {
  store.close();
  vi.useRealTimers();
});

function ts(id: string): string {
  return store.getSession(id)!.updatedAt;
}

describe('monotonic per-session updatedAt', () => {
  it('strictly increases on every distinct write under a frozen clock', () => {
    const session = store.createSession({ title: 'Seq' });
    const id = session.id;
    const seen = [ts(id)];
    const step = () => {
      const next = ts(id);
      expect(next > seen.at(-1)!).toBe(true);
      seen.push(next);
    };
    store.updateSession(id, { title: 'Renamed' });
    step();
    expect(store.claimSessionRun(id, {}, 'run-1')).toBe(true);
    step();
    const user = store.appendMessage(id, 'user', 'hello there');
    step();
    const assistant = store.appendMessage(id, 'assistant', 'working');
    step();
    store.updateMessage(assistant.id, { content: 'working hard' });
    step();
    const unchangedAt = ts(id);
    store.updateMessage(assistant.id, { content: 'working hard' });
    expect(ts(id)).toBe(unchangedAt);
    const call = store.addToolCall({
      sessionId: id,
      messageId: assistant.id,
      tool: 'bash',
      args: { command: 'ls' },
    });
    step();
    store.updateToolCall(call.id, { status: 'success', result: 'done' });
    step();
    const beforeNoop = ts(id);
    store.updateToolCall(call.id, { status: 'success', result: 'done' });
    expect(ts(id)).toBe(beforeNoop);
    store.setTodos(id, [{ id: 't1', content: 'task', status: 'pending' }]);
    step();
    store.mergeStats(id, { promptTokens: 1 });
    step();
    expect(store.releaseSessionRun(id, 'run-1', 'idle')).toBe(true);
    step();
    // Zero-row rewind cut (anchor is the last message) still advances.
    store.truncateMessagesFrom(id, assistant.id);
    step();
    void user;
  });

  it('advances past a persisted future timestamp after the clock jumps back', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ts-'));
    const dbPath = path.join(dir, 'test.db');
    try {
      vi.setSystemTime(T0 + 60_000);
      const future = new HarnessStore(dbPath);
      const session = future.createSession();
      const futureTs = future.getSession(session.id)!.updatedAt;
      future.close();
      // Fresh store instance, clock back at T0: the helper compares the
      // persisted row, not any module-level cache.
      vi.setSystemTime(T0);
      const reopened = new HarnessStore(dbPath);
      try {
        reopened.updateSession(session.id, { title: 'after jump' });
        const next = reopened.getSession(session.id)!.updatedAt;
        expect(Date.parse(next)).toBe(Date.parse(futureTs) + 1);
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cleanupStale advances an unowned stale row exactly once', () => {
    const session = store.createSession();
    store.updateSession(session.id, { status: 'running' });
    const before = ts(session.id);
    store.cleanupStale();
    const after = store.getSession(session.id)!;
    expect(after.status).toBe('error');
    expect(Date.parse(after.updatedAt)).toBe(Date.parse(before) + 1);
  });

  it('cleanupStale clears a future-timestamped owned claim after a backward jump', () => {
    vi.setSystemTime(T0 + 3_600_000);
    const session = store.createSession();
    expect(store.claimSessionRun(session.id, {}, 'run-1')).toBe(true);
    const before = ts(session.id);
    vi.setSystemTime(T0);
    store.cleanupStale();
    const after = store.getSession(session.id)!;
    expect(after.status).toBe('error');
    expect(Date.parse(after.updatedAt)).toBe(Date.parse(before) + 1);
  });

  it('cleanupStale preserves fresh owned claims within the skew tolerance', () => {
    vi.setSystemTime(T0 + 2_000);
    const session = store.createSession();
    expect(store.claimSessionRun(session.id, {}, 'run-1')).toBe(true);
    const before = ts(session.id);
    vi.setSystemTime(T0);
    store.cleanupStale();
    const after = store.getSession(session.id)!;
    expect(after.status).toBe('running');
    expect(after.updatedAt).toBe(before);
  });

  it('cleanupStale leaves a fresh owned running session and its tool untouched', () => {
    const session = store.createSession();
    expect(store.claimSessionRun(session.id, {}, 'run-1')).toBe(true);
    const assistant = store.appendMessage(session.id, 'assistant', 'working');
    store.addToolCall({
      sessionId: session.id,
      messageId: assistant.id,
      tool: 'bash',
      args: {},
      status: 'running',
    });
    const before = ts(session.id);
    store.cleanupStale();
    const after = store.getSession(session.id)!;
    expect(after.status).toBe('running');
    expect(after.updatedAt).toBe(before);
    expect(after.messages[0]!.toolCalls[0]!.status).toBe('running');
  });

  it('cleanupStale interrupts orphan tool rows with no session row', () => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const stamp = new Date().toISOString();
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.prepare(
        `INSERT INTO tool_calls (id, session_id, message_id, tool, args_json, status, created_at, updated_at)
         VALUES ('orphan-tool', 'ghost-session', NULL, 'bash', '{}', 'running', ?, ?)`,
      ).run(stamp, stamp);
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
    store.cleanupStale();
    const row = db
      .prepare('SELECT status FROM tool_calls WHERE id = ?')
      .get('orphan-tool') as unknown as { status: string };
    expect(row.status).toBe('interrupted');
  });

  it('cleanupStale advances tool-only sessions once without changing status', () => {
    const session = store.createSession();
    const assistant = store.appendMessage(session.id, 'assistant', 'working');
    store.addToolCall({
      sessionId: session.id,
      messageId: assistant.id,
      tool: 'bash',
      args: {},
      status: 'running',
    });
    const before = ts(session.id);
    store.cleanupStale();
    const after = store.getSession(session.id)!;
    expect(after.status).toBe('idle');
    expect(Date.parse(after.updatedAt)).toBe(Date.parse(before) + 1);
    expect(after.messages[0]!.toolCalls[0]!.status).toBe('interrupted');
  });
});

describe('monotonic helper and write error paths', () => {
  it('nextSessionUpdatedAt handles invalid, older, and newer inputs', () => {
    const base = new Date(T0).toISOString();
    expect(nextSessionUpdatedAt('not-a-date', base)).toBe(base);
    expect(nextSessionUpdatedAt(base, new Date(T0 + 5_000).toISOString())).toBe(
      new Date(T0 + 5_000).toISOString(),
    );
    expect(nextSessionUpdatedAt(base, base)).toBe(new Date(T0 + 1).toISOString());
    expect(nextSessionUpdatedAt(new Date(T0 + 5_000).toISOString(), base)).toBe(
      new Date(T0 + 5_001).toISOString(),
    );
  });

  it('rolls back and rethrows on failing writes without advancing the session', () => {
    const session = store.createSession();
    const id = session.id;
    const assistant = store.appendMessage(id, 'assistant', 'working');
    const before = ts(id);
    // Append to a missing session violates the FK inside its transaction.
    expect(() => store.appendMessage('missing-session', 'user', 'x')).toThrow();
    // Circular meta fails during JSON.stringify serialization before
    // updateMessage starts its transaction (unlike the FK failures).
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => store.updateMessage(assistant.id, { meta: circular as never })).toThrow();
    expect(ts(id)).toBe(before);
    // Tool-call insert into a missing session rolls back the same way.
    expect(() =>
      store.addToolCall({ sessionId: 'missing-session', messageId: null, tool: 'bash', args: {} }),
    ).toThrow();
    // Tool-call update to a missing message violates its FK in-transaction.
    const call = store.addToolCall({
      sessionId: id,
      messageId: assistant.id,
      tool: 'bash',
      args: {},
    });
    const beforeUpdate = ts(id);
    expect(() => store.updateToolCall(call.id, { messageId: 'missing-message' })).toThrow();
    expect(ts(id)).toBe(beforeUpdate);
    // A failure inside updateMessage's own transaction rolls back quietly
    // and surfaces the trigger error, leaving the row unchanged.
    const db = (store as unknown as { db: { exec(sql: string): void; isTransaction: boolean } }).db;
    db.exec(
      "CREATE TRIGGER fail_messages_update BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'boom'); END;",
    );
    expect(() => store.updateMessage(assistant.id, { content: 'never lands' })).toThrow('boom');
    expect(db.isTransaction).toBe(false);
    db.exec('DROP TRIGGER fail_messages_update');
    expect(store.getSession(id)!.messages[0]!.content).toBe('working');
  });

  it('preserves the original write error when ROLLBACK itself fails', () => {
    let inTransaction = false;
    let rollbacks = 0;
    const fakeDb = {
      get isTransaction() {
        return inTransaction;
      },
      exec(sql: string) {
        if (sql === 'BEGIN IMMEDIATE') inTransaction = true;
        if (sql === 'ROLLBACK') {
          rollbacks += 1;
          throw new Error('rollback boom');
        }
      },
      prepare() {
        return {
          get: () => ({ title: 't', updated_at: '2026-01-01T00:00:00.000Z' }),
          run: () => {
            throw new Error('original write boom');
          },
        };
      },
    };
    // No active transaction: the helper is a no-op.
    expect(() => rollbackQuietly(fakeDb as never)).not.toThrow();
    expect(rollbacks).toBe(0);
    inTransaction = true;
    expect(() => rollbackQuietly(fakeDb as never)).not.toThrow();
    expect(rollbacks).toBe(1);
    inTransaction = false;
    // The repository catch must surface the write failure, not the
    // rollback failure from its cleanup.
    expect(() => appendMessage(fakeDb as never, 's1', 'user', 'x')).toThrow('original write boom');
    expect(rollbacks).toBe(2);
  });

  it('setTodos and mergeStats tolerate missing sessions', () => {
    expect(() => store.setTodos('missing-session', [])).not.toThrow();
    expect(() => store.mergeStats('missing-session', { promptTokens: 1 })).not.toThrow();
  });
});

describe('updateToolCall field-change touches', () => {
  it('advances only when a displayable field changes', () => {
    const session = store.createSession();
    const assistant = store.appendMessage(session.id, 'assistant', 'working');
    const call = store.addToolCall({
      sessionId: session.id,
      messageId: assistant.id,
      tool: 'bash',
      args: { command: 'ls' },
    });
    const afterAdd = ts(session.id);
    // Duration-only change advances.
    store.updateToolCall(call.id, { durationMs: 5 });
    expect(ts(session.id) > afterAdd).toBe(true);
    const afterDuration = ts(session.id);
    // Same args object content does not advance.
    store.updateToolCall(call.id, { args: { command: 'ls' } });
    expect(ts(session.id)).toBe(afterDuration);
    // Data transition null -> value advances; value -> null advances.
    store.updateToolCall(call.id, { data: { stdout: 'x' } });
    expect(ts(session.id) > afterDuration).toBe(true);
    const afterData = ts(session.id);
    store.updateToolCall(call.id, { data: null });
    expect(ts(session.id) > afterData).toBe(true);
    // Same messageId does not advance.
    const afterNull = ts(session.id);
    store.updateToolCall(call.id, { messageId: assistant.id });
    expect(ts(session.id)).toBe(afterNull);
    // Args change advances.
    store.updateToolCall(call.id, { args: { command: 'pwd' } });
    expect(ts(session.id) > afterNull).toBe(true);
  });

  it('no-op patches leave tool and session timestamps untouched; changed patches pair one clock', () => {
    const session = store.createSession();
    const assistant = store.appendMessage(session.id, 'assistant', 'working');
    const call = store.addToolCall({
      sessionId: session.id,
      messageId: assistant.id,
      tool: 'bash',
      args: { command: 'ls' },
    });
    const toolBefore = store.getToolCall(call.id)!;
    const sessionBefore = ts(session.id);
    vi.setSystemTime(T0 + 60_000);
    const noop = store.updateToolCall(call.id, {});
    expect(noop!.updatedAt).toBe(toolBefore.updatedAt);
    expect(store.getToolCall(call.id)!.updatedAt).toBe(toolBefore.updatedAt);
    expect(ts(session.id)).toBe(sessionBefore);
    const sameValue = store.updateToolCall(call.id, { status: 'running', args: { command: 'ls' } });
    expect(sameValue!.updatedAt).toBe(toolBefore.updatedAt);
    expect(ts(session.id)).toBe(sessionBefore);
    const changed = store.updateToolCall(call.id, { status: 'success', result: 'done' });
    expect(changed!.updatedAt).toBe(new Date(T0 + 60_000).toISOString());
    expect(changed!.updatedAt > toolBefore.updatedAt).toBe(true);
    // The session advanced to the very same captured timestamp.
    expect(ts(session.id)).toBe(changed!.updatedAt);
  });

  it('mergeStats surfaces store errors from its transaction', () => {
    const doomed = new HarnessStore(':memory:');
    try {
      const raw = (doomed as unknown as { db: { close(): void } }).db;
      raw.close();
      expect(() => doomed.mergeStats('missing', { promptTokens: 1 })).toThrow();
    } finally {
      doomed.close();
    }
  });
});

describe('transaction joining and orphan rows', () => {
  function rawDb(s: HarnessStore): {
    exec(sql: string): void;
    prepare(sql: string): { run(...args: unknown[]): unknown };
    isTransaction: boolean;
  } {
    return (s as unknown as { db: never }).db;
  }

  it('joins a caller-owned transaction without committing it', () => {
    const session = store.createSession();
    const assistant = store.appendMessage(session.id, 'assistant', 'working');
    const db = rawDb(store);
    db.exec('BEGIN IMMEDIATE');
    const call = store.addToolCall({
      sessionId: session.id,
      messageId: assistant.id,
      tool: 'bash',
      args: {},
    });
    expect(db.isTransaction).toBe(true);
    store.updateToolCall(call.id, { status: 'success', result: 'ok' });
    expect(db.isTransaction).toBe(true);
    store.updateMessage(assistant.id, { content: 'joined edit' });
    expect(db.isTransaction).toBe(true);
    db.exec('COMMIT');
    expect(store.getToolCall(call.id)?.status).toBe('success');
  });

  it('skips the session touch when the parent session row is gone', () => {
    const session = store.createSession();
    const assistant = store.appendMessage(session.id, 'assistant', 'working');
    const call = store.addToolCall({
      sessionId: session.id,
      messageId: assistant.id,
      tool: 'bash',
      args: {},
    });
    const db = rawDb(store);
    db.exec('PRAGMA foreign_keys = OFF');
    db.prepare('DELETE FROM sessions WHERE id = ?').run(session.id);
    db.exec('PRAGMA foreign_keys = ON');
    expect(store.getSession(session.id)).toBeNull();
    expect(() => store.updateMessage(assistant.id, { content: 'orphan edit' })).not.toThrow();
    expect(() => store.updateToolCall(call.id, { status: 'success', result: 'ok' })).not.toThrow();
  });

  it('cleanupStale and truncate roll back when a trigger aborts the write', () => {
    const session = store.createSession();
    const first = store.appendMessage(session.id, 'user', 'one');
    store.appendMessage(session.id, 'user', 'two');
    store.updateSession(session.id, { status: 'running' });
    const db = rawDb(store);
    db.exec(
      "CREATE TRIGGER fail_sessions_update BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'boom'); END;",
    );
    expect(() => store.cleanupStale()).toThrow();
    db.exec('DROP TRIGGER fail_sessions_update');
    db.exec(
      "CREATE TRIGGER fail_messages_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'boom'); END;",
    );
    expect(() => store.truncateMessagesFrom(session.id, first.id)).toThrow();
    db.exec('DROP TRIGGER fail_messages_delete');
    expect(db.isTransaction).toBe(false);
  });
});

describe('duplicate tool ids and delete rollback', () => {
  it('suffixes a third duplicate provider id and tolerates missing args', () => {
    const session = store.createSession();
    const message = store.appendMessage(session.id, 'assistant', 'working');
    const ids = [0, 1, 2].map(
      () =>
        store.addToolCall({
          sessionId: session.id,
          messageId: message.id,
          tool: 'bash',
          id: 'dup',
        }).id,
    );
    expect(ids).toEqual(['dup', 'dup#2', 'dup#3']);
  });

  it('deleteSession rolls back when a trigger aborts the delete', () => {
    const session = store.createSession();
    const db = (store as unknown as { db: { exec(sql: string): void; isTransaction: boolean } }).db;
    db.exec(
      "CREATE TRIGGER fail_sessions_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'boom'); END;",
    );
    expect(() => store.deleteSession(session.id)).toThrow();
    expect(db.isTransaction).toBe(false);
    db.exec('DROP TRIGGER fail_sessions_delete');
    expect(store.getSession(session.id)).not.toBeNull();
  });
});
