import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { mapWorkspaceTrust, now } from '../mappers';
import type { WorkspaceTrustRow } from '../rows';
import {
  canonicalPathKey,
  canonicalPathOrNull,
  isRealWorkspaceRoot,
  managedWorkspacePath,
  resolveWorkspacesRoot,
} from '../../workspace';

/**
 * Workspace trust keyed by canonical workspace path. A missing row means
 * untrusted: a folder first seen by this install executes no project
 * config until the user trusts it explicitly, so moving a project to a
 * different folder starts untrusted again. Schema v7 seeded trusted rows
 * for folders known before the flip; schema v8 repairs rows that seeding
 * auto-created for a replacement workspaces root (see
 * repairV7TrustSeeds). Callers canonicalize through workspaceTrustKey so
 * aliases of one folder share one row.
 */
export function getWorkspaceTrust(db: DatabaseSync, workspaceKey: string): boolean {
  const row = db
    .prepare('SELECT * FROM workspace_trust WHERE workspace_path = ?')
    .get(workspaceKey) as unknown as WorkspaceTrustRow | undefined;
  return row ? mapWorkspaceTrust(row).trusted : false;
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

/**
 * Repairs trust rows the shipped v7 seed may have auto-created for a
 * replacement workspaces root. Only trusted=1 rows derived from scratch
 * session ids are touched. A still-symlinked root deletes current and
 * historical derived keys (an explicit trusted row on a replacement
 * target itself cannot be distinguished from the seeded row and goes
 * too, fail-closed); a now-real root keeps the legitimate canonical
 * row and deletes stale basename matches not backed by a project
 * folder or a session folder snapshot. Recorded scratch paths are
 * not backing references in either branch: a path backfilled while
 * the root pointed at a replacement is indistinguishable from the
 * stale seed it would preserve, so it fails closed too.
 */
export function repairV7TrustSeeds(db: DatabaseSync): void {
  const deleteTrust = db.prepare(
    'DELETE FROM workspace_trust WHERE workspace_path = ? AND trusted = 1',
  );
  const rows = db
    .prepare(`SELECT id FROM sessions WHERE workspace_kind = 'scratch'`)
    .all() as unknown as Array<{ id: string }>;
  const root = resolveWorkspacesRoot();
  // Stored reference paths (project folders and session snapshots) are
  // explicit folders, not auto-seeded replacement rows, even when their
  // basename collides with a scratch session id. Recorded scratch paths
  // deliberately do not protect here in either branch: they may
  // themselves be a seed backfilled while the root was retargeted.
  const storedPaths = new Set<string>();
  const remember = (stored: string): void => {
    // A crafted database can store a blob in a TEXT column, which the
    // driver returns as bytes: such a value names no folder and must
    // not abort the repair migration.
    if (typeof stored !== 'string' || stored === '') return;
    const resolved = path.resolve(stored);
    storedPaths.add(resolved);
    // A symlink alias protects only its own spelling: adding its
    // canonical target would let the alias preserve a stale seed row
    // that an unrelated scratch session later reaches through the root.
    if (canonicalPathKey(stored) === resolved) storedPaths.add(resolved);
  };
  for (const row of db
    .prepare(`SELECT path FROM projects WHERE path IS NOT NULL AND path <> ''`)
    .all() as Array<{ path: string }>) {
    remember(row.path);
  }
  for (const row of db
    .prepare(
      `SELECT workspace_path FROM sessions
       WHERE workspace_path IS NOT NULL AND workspace_path <> ''`,
    )
    .all() as Array<{ workspace_path: string }>) {
    remember(row.workspace_path);
  }
  const trustedKeys = (
    db.prepare('SELECT workspace_path FROM workspace_trust WHERE trusted = 1').all() as Array<{
      workspace_path: string;
    }>
  )
    .map((row) => row.workspace_path)
    .filter((key) => typeof key === 'string' && key !== '');
  if (!isRealWorkspaceRoot(root)) {
    for (const row of rows) {
      let key: string;
      try {
        key = canonicalPathKey(managedWorkspacePath(row.id));
      } catch {
        continue;
      }
      if (!storedPaths.has(key)) deleteTrust.run(key);
      // Historical seeds from an earlier replacement root share only
      // the session-id basename with the current derived key.
      for (const candidate of trustedKeys) {
        if (path.basename(candidate) === row.id && !storedPaths.has(candidate)) {
          deleteTrust.run(candidate);
        }
      }
    }
    return;
  }
  const canonicalRoot = canonicalPathOrNull(root);
  if (canonicalRoot === null) return;
  for (const row of rows) {
    let expected: string;
    try {
      managedWorkspacePath(row.id);
      expected = path.join(canonicalRoot, row.id);
    } catch {
      continue;
    }
    for (const key of trustedKeys) {
      if (path.basename(key) === row.id && key !== expected && !storedPaths.has(key)) {
        deleteTrust.run(key);
      }
    }
  }
}
