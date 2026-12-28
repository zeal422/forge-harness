import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { POST as resolveApproval } from '@/app/api/approvals/route';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { getStore, resetStoreForTests } from '@/lib/db';
import { canonicalPathKey } from '@/lib/workspace';
import { captureWorkspaceIdentity, releaseWorkspaceIdentity } from '@/lib/workspace-identity';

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
    const workspaceKey = canonicalPathKey(path.join(workspacesRoot, session.id));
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
      const savedBody = (await saved.json()) as {
        ruleSaved: boolean;
        ruleActive: boolean;
        savedRule: string | null;
      };
      expect(savedBody.ruleSaved).toBe(true);
      // This workspace was never trusted, so the saved rule is inert.
      expect(savedBody.ruleActive).toBe(false);
      expect(savedBody.savedRule).toContain('[redacted] deploy prod*');
      await expect(successPromise).resolves.toEqual({ decision: 'allow' });
      // The stored rule keeps the original specifier so it still matches.
      const afterSuccess = getStore().listPermissionRules(undefined, workspaceKey);
      expect(afterSuccess).toHaveLength(1);
      expect(afterSuccess[0]).toMatchObject({
        pattern: 'hunter2secretvalue99 deploy prod*',
        effect: 'allow',
        scope: 'workspace',
        workspacePath: workspaceKey,
      });
      // Workspace-scoped saves do not leak into the global list.
      expect(getStore().listPermissionRules()).toEqual([]);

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
      expect(getStore().listPermissionRules(undefined, workspaceKey)).toHaveLength(1);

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
      expect(getStore().listPermissionRules(undefined, workspaceKey)).toHaveLength(1);
    } finally {
      registry.finish(session.id, 'completed');
      if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
      else process.env.HARNESS_WORKSPACES = previousWorkspaces;
      fs.rmSync(workspacesRoot, { recursive: true, force: true });
    }
  });

  it('fails closed without any workspace identity, including after same-path replacement', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-approvals-noid-')));
    const folder = path.join(dir, 'proj');
    fs.mkdirSync(folder, { recursive: true });
    const store = getStore();
    const registry = getRunRegistry();
    const project = store.createProject({ name: 'NoId', path: folder });
    const session = store.createSession({
      permissionMode: 'default',
      projectId: project.id,
      workspacePath: folder,
    });
    try {
      // Direct-caller run: workspace is registered but carries no
      // workspaceIdentity, and a project session has no stored scratch
      // identity. Persistence must fail closed both times below.
      registry.start(session.id, 'run-noid', folder);
      const first = registry.requestApproval(
        session.id,
        {
          callId: 'c-noid-1',
          interactionId: 'int-noid-1',
          toolCallInstanceId: 'inst-noid-1',
          tool: 'bash',
          args: { command: 'npm run build' },
          ruleArgs: { command: 'npm run build' },
          reason: 'build',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const firstRes = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-noid-1',
          interactionId: 'int-noid-1',
          decision: 'allow',
          always: true,
        }),
      );
      expect(firstRes.status).toBe(200);
      await expect(firstRes.json()).resolves.toMatchObject({
        ruleSaved: false,
        savedRule: null,
        ruleActive: false,
      });
      // The approval itself resolved and the in-run scoped rule applies.
      await expect(first).resolves.toEqual({ decision: 'allow' });
      expect(registry.getScopedRules(session.id)).toHaveLength(1);
      expect(store.listPermissionRules(undefined, canonicalPathKey(folder))).toEqual([]);

      // Same-path replacement: a fresh directory at the captured path
      // must not inherit persistence either.
      fs.rmSync(folder, { recursive: true, force: true });
      fs.mkdirSync(folder, { recursive: true });
      const second = registry.requestApproval(
        session.id,
        {
          callId: 'c-noid-2',
          interactionId: 'int-noid-2',
          toolCallInstanceId: 'inst-noid-2',
          tool: 'bash',
          args: { command: 'npm run test' },
          ruleArgs: { command: 'npm run test' },
          reason: 'test',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const secondRes = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-noid-2',
          interactionId: 'int-noid-2',
          decision: 'allow',
          always: true,
        }),
      );
      expect(secondRes.status).toBe(200);
      await expect(secondRes.json()).resolves.toMatchObject({
        ruleSaved: false,
        savedRule: null,
        ruleActive: false,
      });
      await expect(second).resolves.toEqual({ decision: 'allow' });
      expect(store.listPermissionRules(undefined, canonicalPathKey(folder))).toEqual([]);
    } finally {
      registry.finish(session.id, 'completed');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports ruleActive true only when the saved workspace rule currently applies', async () => {
    const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-approvals-active-'));
    const previousWorkspaces = process.env.HARNESS_WORKSPACES;
    process.env.HARNESS_WORKSPACES = workspacesRoot;
    const store = getStore();
    const registry = getRunRegistry();
    const session = store.createSession({ permissionMode: 'default' });
    const workspaceKey = canonicalPathKey(path.join(workspacesRoot, session.id));
    store.setWorkspaceTrust(workspaceKey, true);
    try {
      registry.start(session.id, 'run-active');
      const promise = registry.requestApproval(
        session.id,
        {
          callId: 'c-active',
          interactionId: 'int-active',
          toolCallInstanceId: 'inst-active',
          tool: 'bash',
          args: { command: 'npm run lint' },
          ruleArgs: { command: 'npm run lint' },
          reason: 'lint',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const res = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-active',
          interactionId: 'int-active',
          decision: 'allow',
          always: true,
        }),
      );
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ ruleSaved: true, ruleActive: true });
      await expect(promise).resolves.toEqual({ decision: 'allow' });
      expect(store.listPermissionRules(undefined, workspaceKey)).toHaveLength(1);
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
    const runIdentity = captureWorkspaceIdentity(folderA);
    try {
      registry.start(session.id, 'run-move', folderA, runIdentity);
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
      expect(
        store
          .listPermissionRules(undefined, canonicalPathKey(folderA))
          .filter((rule) => rule.tool === 'write_file'),
      ).toEqual([
        expect.objectContaining({
          tool: 'write_file',
          pattern: 'src/**',
          effect: 'allow',
          scope: 'workspace',
        }),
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
          .listPermissionRules(undefined, canonicalPathKey(folderA))
          .filter((rule) => rule.tool === 'write_file' || rule.tool === 'edit_file'),
      ).toHaveLength(2);
    } finally {
      registry.finish(session.id, 'completed');
      releaseWorkspaceIdentity(runIdentity);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to persist a remembered rule when the captured workspace was replaced by a symlink', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-approvals-swap-')));
    const folderA = path.join(dir, 'a');
    const folderB = path.join(dir, 'b');
    fs.mkdirSync(folderA, { recursive: true });
    fs.mkdirSync(folderB, { recursive: true });
    const store = getStore();
    const registry = getRunRegistry();
    const session = store.createSession({ permissionMode: 'default' });
    try {
      registry.start(session.id, 'run-swap', folderA);
      const promise = registry.requestApproval(
        session.id,
        {
          callId: 'c-swap',
          interactionId: 'int-swap',
          toolCallInstanceId: 'inst-swap',
          tool: 'bash',
          args: { command: 'deploy prod' },
          ruleArgs: { command: 'deploy prod' },
          reason: 'needs approval',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      // The captured folder is replaced by a symlink to folder B after the
      // run started: persisting must not redirect the rule to B. Capture
      // A's key first: after the swap canonicalPathKey(folderA) resolves
      // to B, so asserting with it later would test the same key twice.
      const folderAKey = canonicalPathKey(folderA);
      fs.renameSync(folderA, path.join(dir, 'a-moved'));
      fs.symlinkSync(folderB, folderA, 'dir');
      const res = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-swap',
          interactionId: 'int-swap',
          decision: 'allow',
          always: true,
        }),
      );
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ ruleSaved: false, savedRule: null });
      await expect(promise).resolves.toEqual({ decision: 'allow' });
      // The in-run scoped rule still applies; nothing was persisted anywhere.
      expect(registry.getScopedRules(session.id)).toHaveLength(1);
      expect(store.listPermissionRules()).toEqual([]);
      expect(store.listPermissionRules(undefined, canonicalPathKey(folderB))).toEqual([]);
      expect(store.listPermissionRules(undefined, folderAKey)).toEqual([]);
    } finally {
      registry.finish(session.id, 'completed');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to persist a remembered rule when the captured workspace is gone', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-approvals-gone-')));
    const folderA = path.join(dir, 'a');
    fs.mkdirSync(folderA, { recursive: true });
    const store = getStore();
    const registry = getRunRegistry();
    const session = store.createSession({ permissionMode: 'default' });
    try {
      registry.start(session.id, 'run-gone', folderA);
      const promise = registry.requestApproval(
        session.id,
        {
          callId: 'c-gone',
          interactionId: 'int-gone',
          toolCallInstanceId: 'inst-gone',
          tool: 'bash',
          args: { command: 'deploy prod' },
          ruleArgs: { command: 'deploy prod' },
          reason: 'needs approval',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const folderAKey = canonicalPathKey(folderA);
      fs.rmSync(folderA, { recursive: true, force: true });
      const res = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-gone',
          interactionId: 'int-gone',
          decision: 'allow',
          always: true,
        }),
      );
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ ruleSaved: false, savedRule: null });
      await expect(promise).resolves.toEqual({ decision: 'allow' });
      // The in-run scoped rule still applies; nothing persisted for the
      // unresolvable captured path a later folder could inherit.
      expect(registry.getScopedRules(session.id)).toHaveLength(1);
      expect(store.listPermissionRules(undefined, folderAKey)).toEqual([]);
      expect(store.listPermissionRules()).toEqual([]);
    } finally {
      registry.finish(session.id, 'completed');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to persist when the captured folder was replaced at the same path (stored identity)', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-approvals-repl-')));
    const folderA = path.join(dir, 'a');
    fs.mkdirSync(folderA, { recursive: true });
    const store = getStore();
    const registry = getRunRegistry();
    const session = store.createSession({ permissionMode: 'default' });
    try {
      registry.start(session.id, 'run-repl', folderA);
      const promise = registry.requestApproval(
        session.id,
        {
          callId: 'c-repl',
          interactionId: 'int-repl',
          toolCallInstanceId: 'inst-repl',
          tool: 'bash',
          args: { command: 'deploy prod' },
          ruleArgs: { command: 'deploy prod' },
          reason: 'needs approval',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const folderAKey = canonicalPathKey(folderA);
      fs.renameSync(folderA, path.join(dir, 'a-aside'));
      fs.mkdirSync(folderA);
      const res = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-repl',
          interactionId: 'int-repl',
          decision: 'allow',
          always: true,
        }),
      );
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ ruleSaved: false, savedRule: null });
      await expect(promise).resolves.toEqual({ decision: 'allow' });
      expect(registry.getScopedRules(session.id)).toHaveLength(1);
      expect(store.listPermissionRules(undefined, folderAKey)).toEqual([]);
      expect(store.listPermissionRules()).toEqual([]);
    } finally {
      registry.finish(session.id, 'completed');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not create a workspace directory for a missing session fallback', async () => {
    const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-approvals-missing-'));
    const previousWorkspaces = process.env.HARNESS_WORKSPACES;
    process.env.HARNESS_WORKSPACES = workspacesRoot;
    const registry = getRunRegistry();
    try {
      // No DB session row and no captured run workspace: the old fallback
      // fabricated the managed path. Allow-once still resolves; nothing
      // is persisted and no directory is created.
      registry.start('missing-session-1', 'run-missing');
      const promise = registry.requestApproval(
        'missing-session-1',
        {
          callId: 'c-missing',
          interactionId: 'int-missing',
          toolCallInstanceId: 'inst-missing',
          tool: 'bash',
          args: { command: 'ls prod' },
          ruleArgs: { command: 'ls prod' },
          reason: 'needs approval',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const res = await resolveApproval(
        post({
          sessionId: 'missing-session-1',
          callId: 'c-missing',
          interactionId: 'int-missing',
          decision: 'allow',
          always: true,
        }),
      );
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ ruleSaved: false, savedRule: null });
      await expect(promise).resolves.toEqual({ decision: 'allow' });
      expect(fs.existsSync(path.join(workspacesRoot, 'missing-session-1'))).toBe(false);
      expect(getStore().listPermissionRules()).toEqual([]);
    } finally {
      registry.finish('missing-session-1', 'completed');
      if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
      else process.env.HARNESS_WORKSPACES = previousWorkspaces;
      fs.rmSync(workspacesRoot, { recursive: true, force: true });
    }
  });

  it('refuses to persist when the captured folder was replaced at the same path (run identity)', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-approvals-runi-')));
    const folderA = path.join(dir, 'a');
    fs.mkdirSync(folderA, { recursive: true });
    const store = getStore();
    const registry = getRunRegistry();
    const session = store.createSession({ permissionMode: 'default' });
    let identity: ReturnType<typeof captureWorkspaceIdentity> | null = null;
    try {
      identity = captureWorkspaceIdentity(folderA);
      registry.start(session.id, 'run-runi', folderA, identity);
      const promise = registry.requestApproval(
        session.id,
        {
          callId: 'c-runi',
          interactionId: 'int-runi',
          toolCallInstanceId: 'inst-runi',
          tool: 'bash',
          args: { command: 'deploy prod' },
          ruleArgs: { command: 'deploy prod' },
          reason: 'needs approval',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const folderAKey = canonicalPathKey(folderA);
      fs.renameSync(folderA, path.join(dir, 'a-aside'));
      fs.mkdirSync(folderA);
      const res = await resolveApproval(
        post({
          sessionId: session.id,
          callId: 'c-runi',
          interactionId: 'int-runi',
          decision: 'allow',
          always: true,
        }),
      );
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ ruleSaved: false, savedRule: null });
      await expect(promise).resolves.toEqual({ decision: 'allow' });
      expect(registry.getScopedRules(session.id)).toHaveLength(1);
      expect(store.listPermissionRules(undefined, folderAKey)).toEqual([]);
      expect(store.listPermissionRules()).toEqual([]);
    } finally {
      if (identity) {
        const { releaseWorkspaceIdentity } = await import('@/lib/workspace-identity');
        releaseWorkspaceIdentity(identity);
      }
      registry.finish(session.id, 'completed');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
