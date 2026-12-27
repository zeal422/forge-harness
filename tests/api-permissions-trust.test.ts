import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GET as getPermissions, POST as postPermission } from '@/app/api/permissions/route';
import { GET as getTrust, POST as postTrust } from '@/app/api/workspace/trust/route';
import { GET as getWorkspace } from '@/app/api/workspace/route';
import { getStore, resetStoreForTests } from '@/lib/db';
import { canonicalPathKey, getWorkspacePath } from '@/lib/workspace';

const dirs: string[] = [];

beforeEach(() => {
  resetStoreForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetStoreForTests();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function postRule(body: Record<string, unknown>): Promise<Response> {
  return postPermission(
    new Request('http://localhost/api/permissions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

function getRules(sessionId?: string): Promise<Response> {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  return getPermissions(new Request(`http://localhost/api/permissions${query}`));
}

function postTrustBody(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return postTrust(
    new Request('http://localhost/api/workspace/trust', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
}

interface RuleBody {
  rule: {
    tool: string;
    pattern: string;
    effect: string;
    scope: string;
    sessionId: string | null;
    workspacePath: string | null;
  };
}

describe('POST /api/permissions scopes and ask effect', () => {
  it('accepts ask rules and defaults scope to global', async () => {
    const res = await postRule({ tool: 'bash', pattern: 'deploy *', effect: 'ask' });
    expect(res.status).toBe(201);
    const body = (await res.json()) as RuleBody;
    expect(body.rule.effect).toBe('ask');
    expect(body.rule.scope).toBe('global');
    expect(body.rule.workspacePath).toBeNull();
    expect(body.rule.sessionId).toBeNull();
  });

  it('stores workspace scope resolved server-side from the session', async () => {
    const session = getStore().createSession();
    const expected = canonicalPathKey(getWorkspacePath(session.id));
    const res = await postRule({
      tool: 'bash',
      pattern: 'make test*',
      effect: 'allow',
      scope: 'workspace',
      sessionId: session.id,
      // A client-supplied path must never be honored.
      workspacePath: '/evil/client/path',
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as RuleBody;
    expect(body.rule.scope).toBe('workspace');
    expect(body.rule.workspacePath).toBe(expected);
    expect(body.rule.sessionId).toBeNull();
  });

  it('requires an existing session for workspace and session scopes', async () => {
    const noSession = await postRule({
      tool: 'bash',
      pattern: 'x*',
      effect: 'allow',
      scope: 'workspace',
    });
    expect(noSession.status).toBe(400);
    const unknown = await postRule({
      tool: 'bash',
      pattern: 'x*',
      effect: 'allow',
      scope: 'workspace',
      sessionId: 'missing-session',
    });
    expect(unknown.status).toBe(404);
    const unknownSessionScope = await postRule({
      tool: 'bash',
      pattern: 'x*',
      effect: 'deny',
      scope: 'session',
      sessionId: 'missing-session',
    });
    expect(unknownSessionScope.status).toBe(404);
  });

  it('rejects unknown effects, legacy scopes, and unknown tools', async () => {
    expect((await postRule({ tool: 'bash', pattern: 'x*', effect: 'maybe' })).status).toBe(400);
    expect(
      (await postRule({ tool: 'bash', pattern: 'x*', effect: 'allow', scope: 'project' })).status,
    ).toBe(400);
    expect((await postRule({ tool: 'bogus_tool', pattern: 'x*', effect: 'allow' })).status).toBe(
      400,
    );
    expect(
      (await postRule({ tool: 'bash', pattern: 'x'.repeat(301), effect: 'allow' })).status,
    ).toBe(400);
  });

  it('GET includes workspace rules only for the owning session', async () => {
    const session = getStore().createSession();
    const other = getStore().createSession();
    await postRule({ tool: 'bash', pattern: 'g*', effect: 'allow' });
    await postRule({
      tool: 'bash',
      pattern: 'w*',
      effect: 'allow',
      scope: 'workspace',
      sessionId: session.id,
    });
    await postRule({
      tool: 'bash',
      pattern: 's*',
      effect: 'allow',
      scope: 'session',
      sessionId: session.id,
    });

    const patterns = (rules: RuleBody['rule'][]) => rules.map((rule) => rule.pattern);
    const forSession = (await (await getRules(session.id)).json()) as { rules: RuleBody['rule'][] };
    // Earlier tests in this file share the per-worker store, so assert
    // membership and exclusion rather than the full global list.
    expect(patterns(forSession.rules)).toEqual(expect.arrayContaining(['g*', 'w*', 's*']));
    expect(forSession.rules.find((rule) => rule.pattern === 'w*')!.workspacePath).toBe(
      canonicalPathKey(getWorkspacePath(session.id)),
    );

    const forOther = (await (await getRules(other.id)).json()) as { rules: RuleBody['rule'][] };
    expect(patterns(forOther.rules)).toContain('g*');
    expect(patterns(forOther.rules)).not.toContain('w*');
    expect(patterns(forOther.rules)).not.toContain('s*');

    const anon = (await (await getRules()).json()) as { rules: RuleBody['rule'][] };
    expect(patterns(anon.rules)).toContain('g*');
    expect(patterns(anon.rules)).not.toContain('w*');
    expect(patterns(anon.rules)).not.toContain('s*');
  });
});

describe('workspace trust API', () => {
  it('defaults to untrusted and reports it from GET trust and GET workspace', async () => {
    const session = getStore().createSession();
    const trustRes = await getTrust(
      new Request(`http://localhost/api/workspace/trust?sessionId=${session.id}`),
    );
    expect(trustRes.status).toBe(200);
    await expect(trustRes.json()).resolves.toEqual({
      trusted: false,
      workspace: getWorkspacePath(session.id),
    });

    const wsRes = await getWorkspace(
      new Request(`http://localhost/api/workspace?sessionId=${session.id}`),
    );
    expect(wsRes.status).toBe(200);
    const wsBody = (await wsRes.json()) as { trusted: boolean };
    expect(wsBody.trusted).toBe(false);
  });

  it('validates session, body shape, and same-origin on POST', async () => {
    const session = getStore().createSession();
    const missing = await getTrust(new Request('http://localhost/api/workspace/trust'));
    expect(missing.status).toBe(400);
    const unknown = await getTrust(
      new Request('http://localhost/api/workspace/trust?sessionId=nope'),
    );
    expect(unknown.status).toBe(404);
    const workspace = getWorkspacePath(session.id);
    getStore().setWorkspaceTrust(workspace, true);
    const crossOrigin = await postTrustBody(
      { sessionId: session.id, trusted: false, workspace },
      { Origin: 'https://evil.example' },
    );
    expect(crossOrigin.status).toBe(403);
    const extraKey = await postTrustBody({
      sessionId: session.id,
      trusted: false,
      workspace,
      admin: true,
    });
    expect(extraKey.status).toBe(400);
    const missingWorkspace = await postTrustBody({ sessionId: session.id, trusted: false });
    expect(missingWorkspace.status).toBe(400);
    const wrongType = await postTrustBody({ sessionId: session.id, trusted: 'no', workspace });
    expect(wrongType.status).toBe(400);
    const unknownSession = await postTrustBody({
      sessionId: 'nope',
      trusted: false,
      workspace: '/ws/unknown',
    });
    expect(unknownSession.status).toBe(404);
    // None of the rejected calls changed trust.
    expect(getStore().isWorkspaceTrusted(getWorkspacePath(session.id))).toBe(true);
  });

  it('persists decisions visible from sibling sessions on the same folder', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-trust-api-')));
    dirs.push(dir);
    const store = getStore();
    const project = store.createProject({ name: 'Shared', path: dir });
    const first = store.createSession({ projectId: project.id, workspacePath: dir });
    const second = store.createSession({ projectId: project.id, workspacePath: dir });

    const res = await postTrustBody({ sessionId: first.id, trusted: false, workspace: dir });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ trusted: false });

    const viaSecond = await getTrust(
      new Request(`http://localhost/api/workspace/trust?sessionId=${second.id}`),
    );
    await expect(viaSecond.json()).resolves.toEqual({ trusted: false, workspace: dir });
    const wsBody = (await (
      await getWorkspace(new Request(`http://localhost/api/workspace?sessionId=${second.id}`))
    ).json()) as { trusted: boolean };
    expect(wsBody.trusted).toBe(false);

    const restore = await postTrustBody({ sessionId: second.id, trusted: true, workspace: dir });
    expect(restore.status).toBe(200);
    await expect(restore.json()).resolves.toEqual({ trusted: true });
  });

  it('answers 409 when the scratch workspace was replaced by a symlink after load', async () => {
    const store = getStore();
    const session = store.createSession();
    const workspaceA = getWorkspacePath(session.id);
    const displayed = (await (
      await getTrust(new Request(`http://localhost/api/workspace/trust?sessionId=${session.id}`))
    ).json()) as { workspace: string };
    expect(displayed.workspace).toBe(workspaceA);

    const dirB = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-trust-swap-')));
    dirs.push(dirB);
    store.setWorkspaceTrust(workspaceA, true);
    store.setWorkspaceTrust(dirB, true);
    const movedA = path.join(path.dirname(workspaceA), `moved-${session.id}`);
    fs.renameSync(workspaceA, movedA);
    fs.symlinkSync(dirB, workspaceA, 'dir');
    try {
      const res = await postTrustBody({
        sessionId: session.id,
        trusted: false,
        workspace: displayed.workspace,
      });
      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toMatchObject({ code: 'workspace-changed' });
      // Nothing was written for either folder.
      expect(store.isWorkspaceTrusted(workspaceA)).toBe(true);
      expect(store.isWorkspaceTrusted(dirB)).toBe(true);
    } finally {
      fs.unlinkSync(workspaceA);
      fs.renameSync(movedA, workspaceA);
    }
    // With the original folder restored, its own trust key is untouched
    // (the in-try lookup above followed the symlink to dirB instead).
    expect(store.isWorkspaceTrusted(workspaceA)).toBe(true);
  });

  it('refuses a trust POST bound to a workspace the session no longer resolves to', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-trust-move-')));
    dirs.push(dir);
    const folderA = path.join(dir, 'a');
    const folderB = path.join(dir, 'b');
    fs.mkdirSync(folderA, { recursive: true });
    fs.mkdirSync(folderB, { recursive: true });
    const store = getStore();
    const project = store.createProject({ name: 'Moving', path: folderA });
    const session = store.createSession({ projectId: project.id, workspacePath: folderA });
    store.setWorkspaceTrust(folderA, true);
    store.setWorkspaceTrust(folderB, true);

    const displayed = (await (
      await getTrust(new Request(`http://localhost/api/workspace/trust?sessionId=${session.id}`))
    ).json()) as { trusted: boolean; workspace: string };
    expect(displayed.workspace).toBe(folderA);

    expect(store.updateProject(project.id, { path: folderB })).not.toBeNull();

    // The displayed (old) workspace no longer matches: 409, no write to
    // either folder's trust row.
    const stale = await postTrustBody({
      sessionId: session.id,
      trusted: false,
      workspace: displayed.workspace,
    });
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({ code: 'workspace-changed' });
    expect(store.isWorkspaceTrusted(folderA)).toBe(true);
    expect(store.isWorkspaceTrusted(folderB)).toBe(true);

    const current = await postTrustBody({
      sessionId: session.id,
      trusted: false,
      workspace: folderB,
    });
    expect(current.status).toBe(200);
    await expect(current.json()).resolves.toEqual({ trusted: false });
    expect(store.isWorkspaceTrusted(folderB)).toBe(false);
    expect(store.isWorkspaceTrusted(folderA)).toBe(true);
  });

  it('writes trust under the validated key even if the folder swaps during the write', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-trust-key-')));
    dirs.push(dir);
    const folderA = path.join(dir, 'a');
    const folderB = path.join(dir, 'b');
    const movedA = path.join(dir, 'a-moved');
    fs.mkdirSync(folderA, { recursive: true });
    fs.mkdirSync(folderB, { recursive: true });
    const store = getStore();
    const project = store.createProject({ name: 'Keyed', path: folderA });
    const session = store.createSession({ projectId: project.id, workspacePath: folderA });
    store.setWorkspaceTrust(folderB, true);

    const seenKeys: string[] = [];
    const original = store.setWorkspaceTrustKey.bind(store);
    vi.spyOn(store, 'setWorkspaceTrustKey').mockImplementation((key, trusted) => {
      seenKeys.push(key);
      // The swap lands after route validation, at the write itself.
      fs.renameSync(folderA, movedA);
      fs.symlinkSync(folderB, folderA, 'dir');
      return original(key, trusted);
    });
    try {
      const res = await postTrustBody({
        sessionId: session.id,
        trusted: false,
        workspace: folderA,
      });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ trusted: false });
      expect(seenKeys).toEqual([folderA]);
    } finally {
      vi.restoreAllMocks();
      if (fs.lstatSync(folderA).isSymbolicLink()) fs.unlinkSync(folderA);
      if (fs.existsSync(movedA)) fs.renameSync(movedA, folderA);
    }
    // The row landed on the validated folder, not the symlink target.
    expect(store.isWorkspaceTrustedKey(folderA)).toBe(false);
    expect(store.isWorkspaceTrustedKey(folderB)).toBe(true);
  });

  it('answers 409 fail-closed when canonical resolution fails', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-trust-gone-')));
    dirs.push(dir);
    const folderA = path.join(dir, 'a');
    fs.mkdirSync(folderA, { recursive: true });
    const store = getStore();
    const project = store.createProject({ name: 'Gone', path: folderA });
    const session = store.createSession({ projectId: project.id, workspacePath: folderA });
    store.setWorkspaceTrustKey(folderA, true);
    fs.rmSync(folderA, { recursive: true, force: true });

    const post = await postTrustBody({ sessionId: session.id, trusted: false, workspace: folderA });
    expect(post.status).toBe(409);
    await expect(post.json()).resolves.toMatchObject({ code: 'workspace-changed' });
    // No row was written for the unresolvable lexical path.
    expect(store.isWorkspaceTrustedKey(folderA)).toBe(true);

    // A missing recorded scratch folder fails GET closed with 409: the
    // identity pre-check rejects before resolution can recreate anything.
    const scratch = store.createSession();
    const scratchWorkspace = getWorkspacePath(scratch.id);
    fs.rmSync(scratchWorkspace, { recursive: true, force: true });
    const get = await getTrust(
      new Request(`http://localhost/api/workspace/trust?sessionId=${scratch.id}`),
    );
    expect(get.status).toBe(409);
    await expect(get.json()).resolves.toMatchObject({ code: 'workspace-changed' });
    expect(fs.existsSync(scratchWorkspace)).toBe(false);
  });

  it('answers 409 for a same-path scratch replacement on GET and POST trust', async () => {
    const store = getStore();
    const session = store.createSession();
    const workspace = getWorkspacePath(session.id);
    const displayed = (await (
      await getTrust(new Request(`http://localhost/api/workspace/trust?sessionId=${session.id}`))
    ).json()) as { workspace: string };
    expect(displayed.workspace).toBe(workspace);
    store.setWorkspaceTrust(workspace, true);

    const aside = `${workspace}-aside`;
    fs.renameSync(workspace, aside);
    fs.mkdirSync(workspace);
    try {
      const get = await getTrust(
        new Request(`http://localhost/api/workspace/trust?sessionId=${session.id}`),
      );
      expect(get.status).toBe(409);
      await expect(get.json()).resolves.toMatchObject({ code: 'workspace-changed' });
      const post = await postTrustBody({ sessionId: session.id, trusted: false, workspace });
      expect(post.status).toBe(409);
      await expect(post.json()).resolves.toMatchObject({ code: 'workspace-changed' });
      // No trust write landed, and the replacement folder is untouched.
      expect(store.isWorkspaceTrustedKey(workspace)).toBe(true);
      expect(fs.existsSync(workspace)).toBe(true);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.renameSync(aside, workspace);
    }
  });

  it('refuses an aborted trust POST without writing', async () => {
    const session = getStore().createSession();
    const workspace = getWorkspacePath(session.id);
    getStore().setWorkspaceTrust(workspace, true);
    const controller = new AbortController();
    const fakeReq = {
      method: 'POST',
      url: 'http://localhost/api/workspace/trust',
      headers: new Headers({ 'Content-Type': 'application/json' }),
      signal: controller.signal,
      body: null,
      text: async () => {
        controller.abort();
        return JSON.stringify({ sessionId: session.id, trusted: false, workspace });
      },
    } as unknown as Request;
    const res = await postTrust(fakeReq);
    expect(res.status).toBe(499);
    expect(getStore().isWorkspaceTrusted(workspace)).toBe(true);
    expect(getStore().isWorkspaceTrustedKey(workspace)).toBe(true);
  });
});
