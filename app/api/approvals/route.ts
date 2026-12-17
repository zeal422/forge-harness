import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { proposeRule, type PermissionRule } from '@/lib/agent/permissions';
import { getStore } from '@/lib/db';
import { getWorkspacePath } from '@/lib/workspace';
import { isVercelDeployment } from '@/lib/deploy-target';
export const maxDuration = 300;

const schema = z.object({
  callId: z.string().min(1),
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
  const pending = registry.getPendingApproval(parsed.data.callId);
  // The scoped rule is applied to the current run (and persisted for future
  // ones below), so "always allow" never widens to the bare tool mid-run.
  let proposal: PermissionRule | null = null;
  if (parsed.data.always && parsed.data.decision === 'allow' && pending) {
    try {
      proposal = proposeRule(pending.tool, pending.args, getWorkspacePath(pending.sessionId));
    } catch {
      proposal = null;
    }
  }
  const ok = registry.resolveApproval(
    parsed.data.callId,
    parsed.data.decision,
    parsed.data.always ?? false,
    parsed.data.comment?.trim() || undefined,
    proposal,
  );
  if (!ok)
    return apiError(
      `No pending approval matches this call.${isVercelDeployment() ? ' It may be pending on another instance.' : ''}`,
      404,
    );

  let savedRule: string | null = null;
  if (proposal) {
    try {
      getStore().addPermissionRule({
        tool: proposal.tool,
        pattern: proposal.specifier ?? '',
        effect: 'allow',
        scope: 'project',
      });
      savedRule = proposal.raw;
    } catch {
      // The approval itself already succeeded; a failed save must not fail the answer.
    }
  }
  return json({ ok: true, savedRule });
}
