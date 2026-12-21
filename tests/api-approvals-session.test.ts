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
});
