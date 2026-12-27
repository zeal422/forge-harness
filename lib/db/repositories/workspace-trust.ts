import type { DatabaseSync } from 'node:sqlite';
import { mapWorkspaceTrust, now } from '../mappers';
import type { WorkspaceTrustRow } from '../rows';

/**
 * Workspace trust keyed by canonical workspace path. A missing row means
 * trusted: trust is opt-out, so moving a project to a different folder
 * starts trusted again by default. Callers canonicalize through
 * workspaceTrustKey so aliases of one folder share one row.
 */
export function getWorkspaceTrust(db: DatabaseSync, workspaceKey: string): boolean {
  const row = db
    .prepare('SELECT * FROM workspace_trust WHERE workspace_path = ?')
    .get(workspaceKey) as unknown as WorkspaceTrustRow | undefined;
  return row ? mapWorkspaceTrust(row).trusted : true;
}

export function deleteWorkspaceTrust(db: DatabaseSync, workspaceKey: string): void {
  db.prepare('DELETE FROM workspace_trust WHERE workspace_path = ?').run(workspaceKey);
}

export function setWorkspaceTrust(db: DatabaseSync, workspaceKey: string, trusted: boolean): void {
  db.prepare(
    `INSERT INTO workspace_trust (workspace_path, trusted, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(workspace_path) DO UPDATE SET trusted = excluded.trusted, updated_at = excluded.updated_at`,
  ).run(workspaceKey, trusted ? 1 : 0, now());
}
