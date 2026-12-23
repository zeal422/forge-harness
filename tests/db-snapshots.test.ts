import { describe, expect, it } from 'vitest';
import { HarnessStore } from '@/lib/db';

function createStore(): HarnessStore {
  return new HarnessStore(':memory:');
}

describe('snapshots', () => {
  it('stores and lists snapshots in insertion order', () => {
    const store = createStore();
    const session = store.createSession();
    const user = store.appendMessage(session.id, 'user', 'do it');
    const assistant = store.appendMessage(session.id, 'assistant', 'done');

    const record = store.addSnapshot({
      sessionId: session.id,
      messageId: assistant.id,
      files: [
        { path: 'src/a.ts', existed: true, content: 'before' },
        { path: 'created.ts', existed: false, content: null },
      ],
    });
    expect(record.id).toBeTruthy();
    expect(store.listSnapshots(session.id)).toHaveLength(1);
    expect(store.listSnapshots(session.id)[0]).toMatchObject({
      messageId: assistant.id,
      files: [
        { path: 'src/a.ts', existed: true, content: 'before' },
        { path: 'created.ts', existed: false, content: null },
      ],
    });
    expect(record.workspacePath).toBeNull();
    expect(store.listSnapshots(session.id)[0]!.workspacePath).toBeNull();
    void user;
    store.close();
  });

  it('round-trips the workspace a snapshot was captured in', () => {
    const store = createStore();
    const session = store.createSession();
    const message = store.appendMessage(session.id, 'assistant', 'done');
    const record = store.addSnapshot({
      sessionId: session.id,
      messageId: message.id,
      files: [{ path: 'a.txt', existed: true, content: 'before' }],
      workspacePath: '/tmp/some-project',
    });
    expect(record.workspacePath).toBe('/tmp/some-project');
    expect(store.listSnapshots(session.id)[0]!.workspacePath).toBe('/tmp/some-project');
    expect(store.listSnapshotsAfter(session.id, message.id)).toEqual([]);
    store.close();
  });

  it('returns only the snapshots recorded after a given message', () => {
    const store = createStore();
    const session = store.createSession();
    const first = store.appendMessage(session.id, 'assistant', 'first turn');
    const second = store.appendMessage(session.id, 'assistant', 'second turn');
    const third = store.appendMessage(session.id, 'assistant', 'third turn');

    store.addSnapshot({
      sessionId: session.id,
      messageId: first.id,
      files: [{ path: 'one.txt', existed: true, content: 'one' }],
    });
    store.addSnapshot({
      sessionId: session.id,
      messageId: second.id,
      files: [{ path: 'two.txt', existed: true, content: 'two' }],
    });
    store.addSnapshot({
      sessionId: session.id,
      messageId: third.id,
      files: [{ path: 'three.txt', existed: true, content: 'three' }],
    });

    const after = store.listSnapshotsAfter(session.id, first.id);
    expect(after.map((snapshot) => snapshot.messageId)).toEqual([second.id, third.id]);
    expect(store.listSnapshotsAfter(session.id, third.id)).toEqual([]);
    store.close();
  });

  it('keeps at most 100 snapshots per session, newest first', () => {
    const store = createStore();
    const session = store.createSession();
    for (let i = 0; i < 105; i += 1) {
      const message = store.appendMessage(session.id, 'assistant', `turn ${i}`);
      store.addSnapshot({
        sessionId: session.id,
        messageId: message.id,
        files: [{ path: `f${i}.txt`, existed: true, content: String(i) }],
      });
    }
    const snapshots = store.listSnapshots(session.id);
    expect(snapshots).toHaveLength(100);
    const last = snapshots[snapshots.length - 1]!;
    expect(last.files[0]?.path).toBe('f104.txt');
    store.close();
  });

  it('rejects snapshots whose message does not exist (FK enforcement)', () => {
    const store = createStore();
    const session = store.createSession();
    expect(() =>
      store.addSnapshot({
        sessionId: session.id,
        messageId: 'no-such-message',
        files: [],
      }),
    ).toThrow();
    // Cross-session message ids are invisible to this session's undo list:
    // listSnapshotsAfter joins messages on the same session id.
    const other = store.createSession();
    const foreignMessage = store.appendMessage(other.id, 'assistant', 'not mine');
    store.addSnapshot({ sessionId: session.id, messageId: foreignMessage.id, files: [] });
    expect(store.listSnapshotsAfter(session.id, foreignMessage.id)).toEqual([]);
    store.close();
  });
});

describe('truncateMessagesFrom', () => {
  it('removes messages, their tool calls and snapshots after the anchor', () => {
    const store = createStore();
    const session = store.createSession();
    const anchor = store.appendMessage(session.id, 'user', 'start here');
    const m1 = store.appendMessage(session.id, 'assistant', 'reply one');
    const call1 = store.addToolCall({ sessionId: session.id, messageId: m1.id, tool: 'bash' });
    store.appendMessage(session.id, 'user', 'another');
    const m3 = store.appendMessage(session.id, 'assistant', 'reply two');
    store.addSnapshot({
      sessionId: session.id,
      messageId: m1.id,
      files: [{ path: 'x.txt', existed: true, content: 'x' }],
    });
    store.addSnapshot({
      sessionId: session.id,
      messageId: m3.id,
      files: [{ path: 'y.txt', existed: true, content: 'y' }],
    });

    const result = store.truncateMessagesFrom(session.id, anchor.id);
    expect(result.messages).toBe(3);
    expect(result.toolCalls).toBe(1);
    expect(result.snapshots).toBe(2);

    const detail = store.getSession(session.id)!;
    expect(detail.messages.map((message) => message.id)).toEqual([anchor.id]);
    expect(store.getToolCall(call1.id)).toBeNull();
    expect(store.listSnapshots(session.id)).toEqual([]);
    store.close();
  });

  it('returns zero counts for unknown anchors and leaves data intact', () => {
    const store = createStore();
    const session = store.createSession();
    const message = store.appendMessage(session.id, 'user', 'keep');
    const result = store.truncateMessagesFrom(session.id, 'no-such-id');
    expect(result).toEqual({ messages: 0, toolCalls: 0, snapshots: 0 });
    expect(store.getSession(session.id)!.messages).toHaveLength(1);
    void message;
    store.close();
  });

  it('refuses anchors from other sessions', () => {
    const store = createStore();
    const s1 = store.createSession();
    const s2 = store.createSession();
    const foreign = store.appendMessage(s1.id, 'user', 'mine');
    store.appendMessage(s2.id, 'user', 'theirs');
    const result = store.truncateMessagesFrom(s2.id, foreign.id);
    expect(result.messages).toBe(0);
    expect(store.getSession(s2.id)!.messages).toHaveLength(1);
    store.close();
  });
});

describe('mergeStats costUsd', () => {
  it('accumulates cost across runs like the token counters', () => {
    const store = createStore();
    const session = store.createSession();
    store.mergeStats(session.id, {
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      costUsd: 0.5,
    });
    store.mergeStats(session.id, {
      promptTokens: 20,
      completionTokens: 10,
      totalTokens: 30,
      costUsd: 0.25,
    });
    const stats = store.getSession(session.id)!.stats;
    expect(stats.costUsd).toBeCloseTo(0.75, 10);
    expect(stats.totalTokens).toBe(45);
    store.close();
  });

  it('defaults missing costUsd in stored stats to zero', () => {
    const store = createStore();
    const session = store.createSession();
    store.mergeStats(session.id, { promptTokens: 1, completionTokens: 1, totalTokens: 2 });
    expect(store.getSession(session.id)!.stats.costUsd).toBe(0);
    store.close();
  });
});

describe('nested transaction joining', () => {
  it('appendMessage and addSnapshot join a caller transaction', () => {
    const store = createStore();
    try {
      const session = store.createSession();
      const internal = (
        store as unknown as { db: { exec: (sql: string) => void; isTransaction: boolean } }
      ).db;
      internal.exec('BEGIN IMMEDIATE');
      expect(internal.isTransaction).toBe(true);
      try {
        const message = store.appendMessage(session.id, 'user', 'inside outer transaction');
        store.addSnapshot({
          sessionId: session.id,
          messageId: message.id,
          files: [{ path: 'a.txt', existed: true, content: 'before' }],
        });
        expect(store.getSession(session.id)!.messages).toHaveLength(1);
        expect(store.listSnapshots(session.id)).toHaveLength(1);
      } finally {
        internal.exec('ROLLBACK');
      }
      expect(store.getSession(session.id)!.messages).toHaveLength(0);
      expect(store.listSnapshots(session.id)).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});
