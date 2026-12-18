import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { ruleFromRecord, validateRuleInput } from '@/lib/agent/permissions';
import { getStore } from '@/lib/db';
import { collectConfiguredSecrets, redactText } from '@/lib/security/redact';
export const maxDuration = 300;

/** Redaction set for client-facing rule displays; stored patterns stay original for matching. */
function displaySecrets(store: ReturnType<typeof getStore>): ReadonlyArray<string> {
  try {
    return collectConfiguredSecrets(store);
  } catch {
    // The collector never throws for store failures; this guards the
    // contract so env secrets still mask if that ever changes.
    return collectConfiguredSecrets();
  }
}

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
  const secrets = displaySecrets(store);
  const rules = store.listPermissionRules(sessionId).map((record) => ({
    id: record.id,
    tool: record.tool,
    pattern: redactText(record.pattern, { secrets }),
    effect: record.effect,
    scope: record.scope,
    sessionId: record.sessionId,
    createdAt: record.createdAt,
    raw: (() => {
      const raw = ruleFromRecord(record.tool, record.pattern, record.effect)?.raw ?? null;
      return raw === null ? null : redactText(raw, { secrets });
    })(),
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
  const store = getStore();
  // Validate the referenced session here so behavior is uniform on every
  // database shape: fresh schemas enforce it with a foreign key, while
  // upgraded pre-FK tables would otherwise silently store an orphan rule.
  if (parsed.data.scope === 'session') {
    if (!parsed.data.sessionId) {
      return apiError('sessionId is required for session-scoped rules.', 400);
    }
    if (!store.getSession(parsed.data.sessionId)) {
      return apiError('Session not found.', 404);
    }
  }
  let record;
  try {
    record = store.addPermissionRule({
      tool: parsed.data.tool,
      pattern: parsed.data.pattern,
      effect: parsed.data.effect,
      scope: parsed.data.scope,
      sessionId: parsed.data.sessionId ?? null,
    });
  } catch (error) {
    // A session deleted between the check above and the insert trips the
    // fresh-schema foreign key: that is a validation answer, not a 500.
    if (error instanceof Error && /FOREIGN KEY/i.test(error.message)) {
      return apiError('Session not found.', 404);
    }
    throw error;
  }
  const secrets = displaySecrets(store);
  return json(
    { rule: { ...record, pattern: redactText(record.pattern, { secrets }) } },
    { status: 201 },
  );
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
