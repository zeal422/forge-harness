import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { ruleFromRecord, validateRuleInput } from '@/lib/agent/permissions';
import { getStore } from '@/lib/db';
export const maxDuration = 300;

const addSchema = z.object({
  tool: z.string().min(1).max(64),
  pattern: z.string().max(300).optional().default(''),
  effect: z.enum(['allow', 'deny']),
  scope: z.enum(['project', 'session']).optional().default('project'),
  sessionId: z.string().min(1).optional(),
});

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const sessionId = searchParams.get('sessionId');
  const store = getStore();
  const rules = store.listPermissionRules(sessionId).map((record) => ({
    id: record.id,
    tool: record.tool,
    pattern: record.pattern,
    effect: record.effect,
    scope: record.scope,
    sessionId: record.sessionId,
    createdAt: record.createdAt,
    raw: ruleFromRecord(record.tool, record.pattern, record.effect)?.raw ?? null,
  }));
  return json({ rules });
}

export async function POST(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(addSchema, body);
  if (!parsed.success) return apiError(parsed.error);
  const ruleCheck = validateRuleInput(parsed.data.tool, parsed.data.pattern);
  if (!ruleCheck.ok) return apiError(ruleCheck.error, 400);
  const record = getStore().addPermissionRule({
    tool: parsed.data.tool,
    pattern: parsed.data.pattern,
    effect: parsed.data.effect,
    scope: parsed.data.scope,
    sessionId: parsed.data.sessionId ?? null,
  });
  return json({ rule: record }, { status: 201 });
}

export async function DELETE(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { searchParams } = new URL(req.url);
  const id = searchParams.get('id');
  if (!id) return apiError('id is required.', 400);
  const ok = getStore().deletePermissionRule(id);
  if (!ok) return apiError('No permission rule matches this id.', 404);
  return json({ ok: true });
}
