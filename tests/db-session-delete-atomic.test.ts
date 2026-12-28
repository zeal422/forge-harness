import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { HarnessStore } from '@/lib/db';

describe('atomic session and trust deletion', () => {
  function scratchSetup() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-atomic-')));
    const previous = process.env.HARNESS_WORKSPACES;
    process.env.HARNESS_WORKSPACES = root;
    const store = new HarnessStore(':memory:');
    const session = store.createSession({ permissionMode: 'default' });
    const identity = store.getScratchWorkspaceIdentity(session.id)!;
    store.setWorkspaceTrustKey(identity.canonicalPath, true);
    store.addPermissionRule({
      tool: 'bash',
      pattern: 'ls *',
      effect: 'allow',
      scope: 'session',
      sessionId: session.id,
    });
    const cleanup = () => {
      store.close();
      if (previous === undefined) delete process.env.HARNESS_WORKSPACES;
      else process.env.HARNESS_WORKSPACES = previous;
      fs.rmSync(root, { recursive: true, force: true });
    };
    return { store, session, identity, cleanup };
  }

  it('removes the session, its scoped rules, and the trust key together', () => {
    const { store, session, identity, cleanup } = scratchSetup();
    try {
      expect(store.deleteSessionWithTrustKey(session.id, identity.canonicalPath)).toBe(true);
      expect(store.getSession(session.id)).toBeNull();
      expect(store.isWorkspaceTrustedKey(identity.canonicalPath)).toBe(false);
      expect(store.listPermissionRules(session.id)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('keeps session, child records, rules, and trust when the trust delete fails', () => {
    const { store, session, identity, cleanup } = scratchSetup();
    try {
      // Child rows that cascade with the session delete: the rollback
      // must restore every one of them, not just the session row.
      const message = store.appendMessage(session.id, 'assistant', 'working');
      const tool = store.addToolCall({
        sessionId: session.id,
        messageId: message.id,
        tool: 'bash',
        args: { command: 'ls' },
      });
      const snapshot = store.addSnapshot({
        sessionId: session.id,
        messageId: message.id,
        files: [{ path: 'a.txt', existed: false, content: null }],
      });
      const db = (store as unknown as { db: DatabaseSync }).db;
      const childCounts = () =>
        (['messages', 'tool_calls', 'snapshots'] as const).map(
          (table) =>
            (
              db
                .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?`)
                .get(session.id) as {
                n: number;
              }
            ).n,
        );
      expect(childCounts()).toEqual([1, 1, 1]);
      db.exec(`CREATE TRIGGER block_trust_delete BEFORE DELETE ON workspace_trust
        BEGIN SELECT RAISE(ABORT, 'trust delete blocked'); END;`);
      expect(() => store.deleteSessionWithTrustKey(session.id, identity.canonicalPath)).toThrow(
        /trust delete blocked/,
      );
      expect(store.getSession(session.id)).not.toBeNull();
      expect(store.getSession(session.id)!.messages.some((m) => m.id === message.id)).toBe(true);
      expect(store.getToolCall(tool.id)).not.toBeNull();
      expect(store.listSnapshots(session.id).map((s) => s.id)).toEqual([snapshot.id]);
      expect(childCounts()).toEqual([1, 1, 1]);
      expect(store.isWorkspaceTrustedKey(identity.canonicalPath)).toBe(true);
      expect(store.listPermissionRules(session.id)).toHaveLength(1);
      db.exec('DROP TRIGGER block_trust_delete');
      expect(store.deleteSessionWithTrustKey(session.id, identity.canonicalPath)).toBe(true);
      expect(store.getSession(session.id)).toBeNull();
      expect(store.isWorkspaceTrustedKey(identity.canonicalPath)).toBe(false);
      expect(store.listPermissionRules(session.id)).toEqual([]);
      expect(store.listSnapshots(session.id)).toEqual([]);
      expect(store.getToolCall(tool.id)).toBeNull();
      expect(childCounts()).toEqual([0, 0, 0]);
    } finally {
      cleanup();
    }
  });

  it('deletes session and rules without a trust key when none is given', () => {
    const { store, session, identity, cleanup } = scratchSetup();
    try {
      expect(store.deleteSessionWithTrustKey(session.id, null)).toBe(true);
      expect(store.getSession(session.id)).toBeNull();
      expect(store.listPermissionRules(session.id)).toEqual([]);
      expect(store.isWorkspaceTrustedKey(identity.canonicalPath)).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('keeps the trust key when the session delete misses', () => {
    const { store, identity, cleanup } = scratchSetup();
    try {
      expect(store.deleteSessionWithTrustKey('missing-session', identity.canonicalPath)).toBe(
        false,
      );
      expect(store.isWorkspaceTrustedKey(identity.canonicalPath)).toBe(true);
    } finally {
      cleanup();
    }
  });
});
