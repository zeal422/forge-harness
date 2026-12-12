import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { mapPermissionRule, now } from '../mappers';
import type { PermissionRuleRow } from '../rows';
import type { AddPermissionRuleInput, PermissionRuleRecord } from '../types';

export function addPermissionRule(
  db: DatabaseSync,
  input: AddPermissionRuleInput,
): PermissionRuleRecord {
  const scope = input.scope ?? 'project';
  const sessionId = scope === 'session' ? (input.sessionId ?? null) : null;
  const pattern = input.pattern;
  const existing = db
    .prepare(
      'SELECT * FROM permission_rules WHERE tool = ? AND pattern = ? AND effect = ? AND scope = ? AND session_id IS ?',
    )
    .get(input.tool, pattern, input.effect, scope, sessionId) as unknown as
    PermissionRuleRow | undefined;
  if (existing) return mapPermissionRule(existing);

  const id = randomUUID();
  const timestamp = now();
  db.prepare(
    'INSERT INTO permission_rules (id, tool, pattern, effect, scope, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, input.tool, pattern, input.effect, scope, sessionId, timestamp);
  return {
    id,
    tool: input.tool,
    pattern,
    effect: input.effect,
    scope,
    sessionId,
    createdAt: timestamp,
  };
}

/** Project rules plus, when a session id is given, that session's own rules. */
export function listPermissionRules(
  db: DatabaseSync,
  sessionId?: string | null,
): PermissionRuleRecord[] {
  const rows = (sessionId
    ? db
        .prepare(
          'SELECT * FROM permission_rules WHERE scope = ? OR (scope = ? AND session_id = ?) ORDER BY created_at ASC, rowid ASC',
        )
        .all('project', 'session', sessionId)
    : db
        .prepare(
          'SELECT * FROM permission_rules WHERE scope = ? ORDER BY created_at ASC, rowid ASC',
        )
        .all('project')) as unknown as PermissionRuleRow[];
  return rows.map(mapPermissionRule);
}

export function deletePermissionRule(db: DatabaseSync, id: string): boolean {
  const result = db.prepare('DELETE FROM permission_rules WHERE id = ?').run(id);
  return Number(result.changes) > 0;
}
