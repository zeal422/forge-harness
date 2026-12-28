import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { proposeRule, type PermissionRule } from '@/lib/agent/permissions';
import { getStore } from '@/lib/db';
import { canonicalPathOrNull } from '@/lib/workspace';
import { assertWorkspaceIdentity } from '@/lib/workspace-identity';
import {
  birthtimeCapability,
  identityMatchesStat,
  resolveWorkspaceForSession,
} from '@/lib/session-workspace';
import { isVercelDeployment } from '@/lib/deploy-target';
import { collectGuardedSecrets } from '@/lib/agent/run-secrets';
import { redactText } from '@/lib/security/redact';
export const maxDuration = 300;

const schema = z.object({
  sessionId: z.string().min(1),
  callId: z.string().min(1),
  interactionId: z.string().min(1),
  decision: z.enum(['allow', 'deny']),
  always: z.boolean().optional(),
  /** Free-text note attached to the decision; fed back to the model. */
  comment: z.string().max(2000).optional(),
});

export async function POST(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(schema, body);
  if (!parsed.success) return apiError(parsed.error);
  const registry = getRunRegistry();
  const pending = registry.getPendingApproval(
    parsed.data.sessionId,
    parsed.data.callId,
    parsed.data.interactionId,
  );
  // The scoped rule is applied to the current run (and persisted for future
  // ones below), so "always allow" never widens to the bare tool mid-run.
  let proposal: PermissionRule | null = null;
  const workspaceFor = (targetSessionId: string): string => {
    // Rules scope to the workspace the active run captured, not the current
    // project path: a pending approval requested under folder A must still
    // resolve under A even if the project row moved afterward.
    const activeWorkspace = registry.get(targetSessionId)?.workspace;
    if (activeWorkspace) return activeWorkspace;
    const store = getStore();
    const target = store.getSession(targetSessionId);
    // A missing session row has no workspace to scope a rule to. Throwing
    // here fails proposal and persistence closed at every call site
    // instead of fabricating and creating a managed folder for an id
    // that is not a session.
    if (!target) throw new Error(`Session not found: ${targetSessionId}`);
    return resolveWorkspaceForSession(store, target);
  };
  if (parsed.data.always && parsed.data.decision === 'allow' && pending) {
    try {
      proposal = proposeRule(
        pending.tool,
        pending.ruleArgs ?? pending.args,
        workspaceFor(pending.sessionId),
      );
    } catch {
      proposal = null;
    }
  }
  const ok = registry.resolveApproval(
    parsed.data.sessionId,
    parsed.data.callId,
    parsed.data.interactionId,
    parsed.data.decision,
    parsed.data.always ?? false,
    parsed.data.comment?.trim() || undefined,
    proposal,
  );
  if (!ok)
    return apiError(
      `No pending approval matches this call.${isVercelDeployment() ? ' It may be pending on another instance.' : ''}`,
      404,
      undefined,
      isVercelDeployment() ? 'interaction-instance-ambiguous' : 'interaction-not-found',
    );

  let savedRule: string | null = null;
  let ruleSaved = false;
  // Whether the saved workspace rule applies right now: saved rules on
  // an untrusted workspace persist but stay inert until trust is given.
  let ruleActive = false;
  if (proposal) {
    // Persist and display are separate failures: a display-computation
    // throw must not be conflated with a failed save (and vice versa).
    // savedRule stays null unless the rule persisted AND a safe display
    // exists, so the response never claims a save that did not happen.
    // The approval itself already succeeded; neither failure fails it.
    let persisted = false;
    try {
      // Remembered approvals scope to the workspace captured at run start,
      // resolved server-side. The captured path is persisted only when it
      // is still its own canonical identity: if the folder was replaced by
      // a symlink to somewhere else after the run started, re-resolving
      // would silently redirect the saved rule to the replacement target,
      // so the save is skipped instead (the in-run scoped rule from the
      // approval still applies). A resolution failure skips the save
      // safely too, rather than widening the rule to every workspace.
      const captured = path.resolve(workspaceFor(parsed.data.sessionId));
      // Identity must also still name the captured folder itself: a
      // same-path replacement directory would otherwise inherit the rule.
      let identityOk = canonicalPathOrNull(captured) === captured;
      if (identityOk) {
        const runIdentity = registry.get(parsed.data.sessionId)?.workspaceIdentity;
        if (runIdentity) {
          try {
            assertWorkspaceIdentity(captured, runIdentity);
          } catch {
            identityOk = false;
          }
        } else {
          const stored = getStore().getScratchWorkspaceIdentity(parsed.data.sessionId);
          if (stored) {
            try {
              const stat = fs.statSync(captured, { bigint: true });
              const lst = fs.lstatSync(captured);
              identityOk =
                stored.canonicalPath === captured &&
                !lst.isSymbolicLink() &&
                identityMatchesStat(stored, stat, birthtimeCapability(captured));
            } catch {
              identityOk = false;
            }
          } else {
            // No run or stored identity can vouch for this folder (for
            // example a project session in a direct-caller run): fail
            // closed instead of treating canonical shape as identity.
            identityOk = false;
          }
        }
      }
      if (identityOk) {
        getStore().addPermissionRule({
          tool: proposal.tool,
          pattern: proposal.specifier ?? '',
          effect: 'allow',
          scope: 'workspace',
          workspacePath: captured,
        });
        persisted = true;
        ruleSaved = true;
        ruleActive = getStore().isWorkspaceTrusted(captured);
      }
    } catch {
      // Failed save: savedRule stays null below.
    }
    if (persisted) {
      try {
        // The persisted rule keeps the original specifier so it still
        // matches; the response is a display value derived from the
        // redacted client copy, text-redacted again with configured
        // secrets. When the redacted copy proposes nothing (a fetch host
        // masked entire), there is no safe display value, so the
        // response stays null even though the rule persisted.
        const displayProposal = pending
          ? proposeRule(pending.tool, pending.args, workspaceFor(pending.sessionId))
          : null;
        savedRule = displayProposal
          ? redactText(displayProposal.raw, { secrets: collectGuardedSecrets() })
          : null;
      } catch {
        savedRule = null;
      }
    }
  }
  return json({ ok: true, savedRule, ruleSaved, ruleActive });
}
