import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { mapPermissionRule, now } from '../mappers';
import type { PermissionRuleRow } from '../rows';
import type { AddPermissionRuleInput, PermissionRuleRecord } from '../types';

/**
 * Normalizes a rule's scope triple: the legacy 'project' scope is global,
 * global rules carry neither owner, workspace rules carry only the
 * canonical workspace path, and session rules carry only the session id.
 */
function ruleScope(input: AddPermissionRuleInput): {
  scope: PermissionRuleRecord['scope'];
  sessionId: string | null;
  workspacePath: string | null;
} {
  const scope = input.scope === ('project' as string) ? 'global' : (input.scope ?? 'global');
  // A workspace rule matches lookups only by its workspace path, so a
  // missing or blank path would store a rule that can never apply. The
  // path is stored exactly as given: callers pass the captured canonical
  // key, and this layer does not resolve it again.
  if (
    scope === 'workspace' &&
    (typeof input.workspacePath !== 'string' || !input.workspacePath.trim())
  ) {
    throw new Error('Workspace-scoped permission rules require a workspace path.');
  }
  return {
    scope,
    sessionId: scope === 'session' ? (input.sessionId ?? null) : null,
    workspacePath: scope === 'workspace' ? (input.workspacePath ?? null) : null,
  };
}

export function addPermissionRule(
  db: DatabaseSync,
  input: AddPermissionRuleInput,
): PermissionRuleRecord {
  const { scope, sessionId, workspacePath } = ruleScope(input);
  const pattern = input.pattern;
  const existing = db
    .prepare(
      'SELECT * FROM permission_rules WHERE tool = ? AND pattern = ? AND effect = ? AND scope = ? AND session_id IS ? AND workspace_path IS ?',
    )
    .get(input.tool, pattern, input.effect, scope, sessionId, workspacePath) as unknown as
    PermissionRuleRow | undefined;
  if (existing) return mapPermissionRule(existing);

  const id = randomUUID();
  const timestamp = now();
  db.prepare(
    'INSERT INTO permission_rules (id, tool, pattern, effect, scope, session_id, workspace_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, input.tool, pattern, input.effect, scope, sessionId, workspacePath, timestamp);
  return {
    id,
    tool: input.tool,
    pattern,
    effect: input.effect,
    scope,
    sessionId,
    workspacePath,
    createdAt: timestamp,
  };
}

/**
 * Global rules always apply. With a workspace path, that workspace's
 * workspace-scoped rules join; with a session id, that session's own rules
 * join. No arguments return the global rules only.
 */
export function listPermissionRules(
  db: DatabaseSync,
  sessionId?: string | null,
  workspacePath?: string | null,
): PermissionRuleRecord[] {
  const clauses = ["scope = 'global'"];
  const params: string[] = [];
  if (workspacePath) {
    clauses.push('(scope = ? AND workspace_path = ?)');
    params.push('workspace', workspacePath);
  }
  if (sessionId) {
    clauses.push('(scope = ? AND session_id = ?)');
    params.push('session', sessionId);
  }
  const rows = db
    .prepare(
      `SELECT * FROM permission_rules WHERE ${clauses.join(' OR ')} ORDER BY created_at ASC, rowid ASC`,
    )
    .all(...params) as unknown as PermissionRuleRow[];
  return rows.map(mapPermissionRule);
}

export function deletePermissionRule(db: DatabaseSync, id: string): boolean {
  const result = db.prepare('DELETE FROM permission_rules WHERE id = ?').run(id);
  return Number(result.changes) > 0;
}
