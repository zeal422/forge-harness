import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectRecord } from '../../types';
import { mapProject, now, rollbackQuietly } from '../mappers';
import type { ProjectRow } from '../rows';
import type { CreateProjectInput, UpdateProjectInput } from '../types';

const PROJECT_WITH_COUNT = `SELECT p.*, (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id) AS session_count FROM projects p`;

function getByPath(db: DatabaseSync, path: string): ProjectRecord | null {
  const row = db.prepare(`${PROJECT_WITH_COUNT} WHERE p.path = ?`).get(path) as unknown as
    ProjectRow | undefined;
  return row ? mapProject(row) : null;
}

export function getProjectByPath(db: DatabaseSync, path: string): ProjectRecord | null {
  return getByPath(db, path);
}

export function getProject(db: DatabaseSync, id: string): ProjectRecord | null {
  const row = db.prepare(`${PROJECT_WITH_COUNT} WHERE p.id = ?`).get(id) as unknown as
    ProjectRow | undefined;
  return row ? mapProject(row) : null;
}

export function listProjects(
  db: DatabaseSync,
  options: { includeArchived?: boolean } = {},
): ProjectRecord[] {
  const where = options.includeArchived ? '' : ' WHERE p.archived = 0';
  const rows = db
    .prepare(
      `${PROJECT_WITH_COUNT}${where} ORDER BY p.pinned DESC, lower(p.name) ASC, p.created_at ASC`,
    )
    .all() as unknown as ProjectRow[];
  return rows.map(mapProject);
}

export function createProject(db: DatabaseSync, input: CreateProjectInput): ProjectRecord {
  const id = randomUUID();
  const timestamp = now();
  db.prepare(
    `INSERT INTO projects (id, name, path, pinned, archived, created_at, updated_at)
     VALUES (?, ?, ?, 0, 0, ?, ?)`,
  ).run(id, input.name, input.path, timestamp, timestamp);
  return getProject(db, id)!;
}

export function updateProject(
  db: DatabaseSync,
  id: string,
  input: UpdateProjectInput,
): ProjectRecord | null {
  const current = getProject(db, id);
  if (!current) return null;
  const name = input.name ?? current.name;
  const path = input.path ?? current.path;
  const pinned = input.pinned === undefined ? current.pinned : input.pinned;
  const archived = input.archived === undefined ? current.archived : input.archived;
  const changedPath = path !== current.path;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE projects SET name = ?, path = ?, pinned = ?, archived = ?, updated_at = ? WHERE id = ?`,
    ).run(name, path, pinned ? 1 : 0, archived ? 1 : 0, now(), id);
    if (changedPath) {
      // Sessions follow the project to its new folder: their snapshot moves
      // with it so detached reads and list views never point at the old path.
      db.prepare('UPDATE sessions SET workspace_path = ? WHERE project_id = ?').run(path, id);
    }
    db.exec('COMMIT');
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
  return getProject(db, id);
}

/**
 * Unregisters a project. Only registry metadata is deleted: sessions keep
 * their folder snapshot with the project link cleared, so they stay usable
 * in that folder as detached sessions and no file on disk is touched.
 */
export function deleteProject(db: DatabaseSync, id: string): boolean {
  const current = getProject(db, id);
  if (!current) return false;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE sessions SET project_id = NULL, workspace_path = ? WHERE project_id = ?`,
    ).run(current.path, id);
    const settingsColumns = db
      .prepare('PRAGMA table_info(app_settings)')
      .all() as unknown as Array<{
      name: string;
    }>;
    if (settingsColumns.length > 0) {
      db.prepare('UPDATE app_settings SET last_project_id = NULL WHERE last_project_id = ?').run(
        id,
      );
    }
    const result = db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    db.exec('COMMIT');
    return Number(result.changes) > 0;
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
}

export type ProjectPurgeResult =
  { status: 'purged'; deletedSessionIds: string[] } | { status: 'not-found' } | { status: 'busy' };

/**
 * Permanently deletes a project and every session in it (session records
 * only; folders and files on disk are never touched). The active-run
 * guard reads run_owner inside the same IMMEDIATE transaction: claim
 * sets status and owner together, so owner IS NOT NULL is the live-run
 * signal, while a stale running row with NULL owner has no live run
 * (claims require status <> 'running', so nothing can start on it) and
 * is safe to delete. Child rows cascade via foreign keys; scoped
 * permission rules are deleted explicitly for legacy rows that predate
 * the session foreign key, mirroring deleteSession.
 */
export function purgeProject(db: DatabaseSync, id: string): ProjectPurgeResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = getProject(db, id);
    if (!current) {
      db.exec('ROLLBACK');
      return { status: 'not-found' };
    }
    const busy = db
      .prepare('SELECT COUNT(*) AS n FROM sessions WHERE project_id = ? AND run_owner IS NOT NULL')
      .get(id) as unknown as { n: number };
    if (busy.n > 0) {
      db.exec('ROLLBACK');
      return { status: 'busy' };
    }
    const sessionRows = db
      .prepare('SELECT id FROM sessions WHERE project_id = ?')
      .all(id) as unknown as Array<{ id: string }>;
    const deletedSessionIds = sessionRows.map((row) => row.id);
    for (const sessionId of deletedSessionIds) {
      db.prepare('DELETE FROM permission_rules WHERE session_id = ?').run(sessionId);
    }
    db.prepare('DELETE FROM sessions WHERE project_id = ?').run(id);
    const settingsColumns = db
      .prepare('PRAGMA table_info(app_settings)')
      .all() as unknown as Array<{
      name: string;
    }>;
    if (settingsColumns.length > 0) {
      db.prepare('UPDATE app_settings SET last_project_id = NULL WHERE last_project_id = ?').run(
        id,
      );
    }
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    db.exec('COMMIT');
    return { status: 'purged', deletedSessionIds };
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
}
