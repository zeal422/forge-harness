import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { POST as resolveApproval } from '@/app/api/approvals/route';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { getStore, resetStoreForTests } from '@/lib/db';

function post(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/approvals', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  resetStoreForTests();
});

afterEach(() => {
  resetStoreForTests();
  vi.restoreAllMocks();
});

describe('approval session and interaction scoping', () => {
  it('resolves only the matching (sessionId, callId, interactionId) triple', async () => {
    const registry = getRunRegistry();
    const sessionA = getStore().createSession({ permissionMode: 'default' });
    const sessionB = getStore().createSession({ permissionMode: 'default' });
    registry.start(sessionA.id, 'run-a');
    registry.start(sessionB.id, 'run-b');
    try {
      const promiseA = registry.requestApproval(
        sessionA.id,
        {
          callId: 'shared',
          interactionId: 'int-a',
          toolCallInstanceId: 'inst-a',
          tool: 'bash',
          args: { command: 'ls a' },
          reason: 'r',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const promiseB = registry.requestApproval(
        sessionB.id,
        {
          callId: 'shared',
          interactionId: 'int-b',
          toolCallInstanceId: 'inst-b',
          tool: 'bash',
          args: { command: 'ls b' },
          reason: 'r',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      // Wrong session for this interaction.
      const wrongSession = await resolveApproval(
        post({
          sessionId: sessionB.id,
          callId: 'shared',
          interactionId: 'int-a',
          decision: 'allow',
        }),
      );
      expect(wrongSession.status).toBe(404);
      await expect(wrongSession.json()).resolves.toMatchObject({
        code: 'interaction-not-found',
      });
      // Wrong interaction in the right session.
      const wrongInteraction = await resolveApproval(
        post({
          sessionId: sessionA.id,
          callId: 'shared',
          interactionId: 'int-nope',
          decision: 'allow',
        }),
      );
      expect(wrongInteraction.status).toBe(404);
      // Both pendings survive both misses.
      expect(registry.listPending(sessionA.id).approvals).toHaveLength(1);
      expect(registry.listPending(sessionB.id).approvals).toHaveLength(1);
      const ok = await resolveApproval(
        post({
          sessionId: sessionA.id,
          callId: 'shared',
          interactionId: 'int-a',
          decision: 'allow',
        }),
      );
      expect(ok.status).toBe(200);
      await expect(ok.json()).resolves.toMatchObject({
        ok: true,
        ruleSaved: false,
        savedRule: null,
      });
      await expect(promiseA).resolves.toEqual({ decision: 'allow' });
      expect(registry.listPending(sessionB.id).approvals).toHaveLength(1);
      void promiseB;
    } finally {
      registry.finish(sessionA.id, 'completed');
      registry.finish(sessionB.id, 'completed');
    }
  });

  it('answers 400 for missing or empty identity fields without resolving', async () => {
    const registry = getRunRegistry();
    registry.start('s1', 'r1');
    try {
      void registry.requestApproval(
        's1',
        {
          callId: 'c1',
          interactionId: 'int-c1',
          toolCallInstanceId: 'inst-c1',
          tool: 'bash',
          args: {},
          reason: 'r',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      for (const body of [
        { callId: 'c1', interactionId: 'int-c1', decision: 'allow' },
        { sessionId: 's1', interactionId: 'int-c1', decision: 'allow' },
        { sessionId: 's1', callId: 'c1', decision: 'allow' },
        { sessionId: '', callId: 'c1', interactionId: 'int-c1', decision: 'allow' },
        { sessionId: 's1', callId: '', interactionId: 'int-c1', decision: 'allow' },
        { sessionId: 's1', callId: 'c1', interactionId: '', decision: 'allow' },
      ]) {
        const res = await resolveApproval(post(body));
        expect(res.status).toBe(400);
      }
      expect(registry.listPending('s1').approvals).toHaveLength(1);
    } finally {
      registry.finish('s1', 'completed');
    }
  });

  it('reports ruleSaved for always-allow success, failed persistence, and deny', async () => {
    const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-approvals-ws-'));
    const previousWorkspaces = process.env.HARNESS_WORKSPACES;
    process.env.HARNESS_WORKSPACES = workspacesRoot;
    const registry = getRunRegistry();
    const session = getStore().createSession({ permissionMode: 'default' });
    try {
      registry.start(session.id, 'run-rules');
      const successPromise = registry.requestApproval(
        session.id,
        {
          callId: 'c-ok',
          interactionId: 'int-ok',
          toolCallInstanceId: 'inst-ok',
          tool: 'bash',
          args: { command: '[redacted] deploy prod' },
          ruleArgs: { command: 'hunter2secretvalue99 deploy prod' },
          reason: 'needs approval',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const saved = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-ok',
          interactionId: 'int-ok',
          decision: 'allow',
          always: true,
        }),
      );
      expect(saved.status).toBe(200);
      const savedBody = (await saved.json()) as { ruleSaved: boolean; savedRule: string | null };
      expect(savedBody.ruleSaved).toBe(true);
      expect(savedBody.savedRule).toContain('[redacted] deploy prod*');
      await expect(successPromise).resolves.toEqual({ decision: 'allow' });
      // The stored rule keeps the original specifier so it still matches.
      const afterSuccess = getStore().listPermissionRules();
      expect(afterSuccess).toHaveLength(1);
      expect(afterSuccess[0]).toMatchObject({
        pattern: 'hunter2secretvalue99 deploy prod*',
        effect: 'allow',
        scope: 'project',
      });

      // Persistence failure: approval still resolves, ruleSaved false.
      const failedPromise = registry.requestApproval(
        session.id,
        {
          callId: 'c-fail',
          interactionId: 'int-fail',
          toolCallInstanceId: 'inst-fail',
          tool: 'bash',
          args: { command: 'deploy prod' },
          ruleArgs: { command: 'deploy prod' },
          reason: 'needs approval',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      vi.spyOn(getStore(), 'addPermissionRule').mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      const failed = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-fail',
          interactionId: 'int-fail',
          decision: 'allow',
          always: true,
        }),
      );
      expect(failed.status).toBe(200);
      await expect(failed.json()).resolves.toMatchObject({ ruleSaved: false, savedRule: null });
      await expect(failedPromise).resolves.toEqual({ decision: 'allow' });
      expect(getStore().listPermissionRules()).toHaveLength(1);

      // Deny never saves a rule.
      const denyPromise = registry.requestApproval(
        session.id,
        {
          callId: 'c-deny',
          interactionId: 'int-deny',
          toolCallInstanceId: 'inst-deny',
          tool: 'bash',
          args: { command: 'deploy prod' },
          ruleArgs: { command: 'deploy prod' },
          reason: 'needs approval',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const denied = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-deny',
          interactionId: 'int-deny',
          decision: 'deny',
          always: true,
        }),
      );
      expect(denied.status).toBe(200);
      await expect(denied.json()).resolves.toMatchObject({ ruleSaved: false, savedRule: null });
      await expect(denyPromise).resolves.toEqual({ decision: 'deny' });
      // Deny added nothing; the earlier successful rule remains.
      expect(getStore().listPermissionRules()).toHaveLength(1);
    } finally {
      registry.finish(session.id, 'completed');
      if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
      else process.env.HARNESS_WORKSPACES = previousWorkspaces;
      fs.rmSync(workspacesRoot, { recursive: true, force: true });
    }
  });

  it('scopes pending write rules to the run workspace captured before a project move', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-approvals-move-')));
    const folderA = path.join(dir, 'a');
    const folderB = path.join(dir, 'b');
    fs.mkdirSync(folderA, { recursive: true });
    fs.mkdirSync(folderB, { recursive: true });
    const store = getStore();
    const registry = getRunRegistry();
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const session = store.createSession({
      permissionMode: 'default',
      projectId: project.id,
      workspacePath: folderA,
    });
    try {
      registry.start(session.id, 'run-move', folderA);
      // Absolute path under folder A, approved after the project row moved
      // to folder B: the grant must still scope to folder A's directory.
      const absPromise = registry.requestApproval(
        session.id,
        {
          callId: 'c-abs',
          interactionId: 'int-abs',
          toolCallInstanceId: 'inst-abs',
          tool: 'write_file',
          args: { path: path.join(folderA, 'src', 'config.ts') },
          ruleArgs: { path: path.join(folderA, 'src', 'config.ts') },
          reason: 'write',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      expect(store.updateProject(project.id, { path: folderB })).not.toBeNull();
      const absRes = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-abs',
          interactionId: 'int-abs',
          decision: 'allow',
          always: true,
        }),
      );
      expect(absRes.status).toBe(200);
      await expect(absRes.json()).resolves.toMatchObject({
        ruleSaved: true,
        savedRule: 'write_file(src/**)',
      });
      await expect(absPromise).resolves.toEqual({ decision: 'allow' });
      const run = registry.get(session.id)!;
      expect(run.allowedTools.has('write_file')).toBe(false);
      expect(registry.getScopedRules(session.id)).toEqual([
        expect.objectContaining({ tool: 'write_file', specifier: 'src/**' }),
      ]);
      expect(store.listPermissionRules().filter((rule) => rule.tool === 'write_file')).toEqual([
        expect.objectContaining({ tool: 'write_file', pattern: 'src/**', effect: 'allow' }),
      ]);

      // Relative path resolves against the same captured run workspace.
      const relPromise = registry.requestApproval(
        session.id,
        {
          callId: 'c-rel',
          interactionId: 'int-rel',
          toolCallInstanceId: 'inst-rel',
          tool: 'edit_file',
          args: { path: 'src/config.ts' },
          ruleArgs: { path: 'src/config.ts' },
          reason: 'edit',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const relRes = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-rel',
          interactionId: 'int-rel',
          decision: 'allow',
          always: true,
        }),
      );
      expect(relRes.status).toBe(200);
      await expect(relRes.json()).resolves.toMatchObject({
        ruleSaved: true,
        savedRule: 'edit_file(src/**)',
      });
      await expect(relPromise).resolves.toEqual({ decision: 'allow' });
      expect(run.allowedTools.has('edit_file')).toBe(false);
      expect(registry.getScopedRules(session.id)).toHaveLength(2);

      // A path outside the active run workspace yields no scoped proposal
      // and must not fall back to granting the bare file tool.
      const outPromise = registry.requestApproval(
        session.id,
        {
          callId: 'c-out',
          interactionId: 'int-out',
          toolCallInstanceId: 'inst-out',
          tool: 'write_file',
          args: { path: path.join(folderB, 'src', 'config.ts') },
          ruleArgs: { path: path.join(folderB, 'src', 'config.ts') },
          reason: 'write',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const outRes = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-out',
          interactionId: 'int-out',
          decision: 'allow',
          always: true,
        }),
      );
      expect(outRes.status).toBe(200);
      await expect(outRes.json()).resolves.toMatchObject({ ruleSaved: false, savedRule: null });
      await expect(outPromise).resolves.toEqual({ decision: 'allow' });
      expect(run.allowedTools.has('write_file')).toBe(false);
      expect(registry.getScopedRules(session.id)).toHaveLength(2);
      expect(
        store
          .listPermissionRules()
          .filter((rule) => rule.tool === 'write_file' || rule.tool === 'edit_file'),
      ).toHaveLength(2);
    } finally {
      registry.finish(session.id, 'completed');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
