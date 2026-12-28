import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  canonicalPathOrNull,
  isRealWorkspaceRoot,
  managedWorkspacePath,
  resolveWorkspacesRoot,
} from '../workspace';
import { repairV7TrustSeeds } from './repositories/workspace-trust';

/** Bump when SCHEMA_SQL or a migration step changes shape; drives pre-migration backups. */
export const SCHEMA_VERSION = 8;

export const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'idle',
    model TEXT NOT NULL DEFAULT 'gpt-6.2-sol',
    provider_id TEXT NOT NULL DEFAULT 'openai',
    permission_mode TEXT NOT NULL DEFAULT 'default',
    project_id TEXT,
    workspace_path TEXT,
    workspace_kind TEXT NOT NULL DEFAULT 'scratch',
    scratch_workspace_path TEXT,
    scratch_workspace_dev TEXT,
    scratch_workspace_ino TEXT,
    scratch_workspace_birth_ns TEXT,
    system_prompt TEXT,
    todos_json TEXT NOT NULL DEFAULT '[]',
    stats_json TEXT NOT NULL DEFAULT '{}',
    run_owner TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tool_calls (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
    tool TEXT NOT NULL,
    args_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'running',
    result_json TEXT,
    data_json TEXT,
    duration_ms INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS provider_credentials (
    provider_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS permission_rules (
    id TEXT PRIMARY KEY,
    tool TEXT NOT NULL,
    pattern TEXT NOT NULL DEFAULT '',
    effect TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'global',
    session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    workspace_path TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workspace_trust (
    workspace_path TEXT PRIMARY KEY,
    trusted INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS snapshots (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    files_json TEXT NOT NULL DEFAULT '[]',
    workspace_path TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    default_provider_id TEXT,
    default_model TEXT,
    default_permission_mode TEXT,
    last_project_id TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS oauth_pending (
    state TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL,
    code_verifier TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_tools_session ON tool_calls(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_tools_message ON tool_calls(message_id);
  CREATE INDEX IF NOT EXISTS idx_rules_tool ON permission_rules(tool);
  CREATE INDEX IF NOT EXISTS idx_snapshots_session ON snapshots(session_id);
`;

/**
 * Brings permission_rules to the current shape: cascading session FK
 * (v3), workspace_path column (v5), legacy scope='project' rows migrated
 * to 'global' with session_id/workspace_path normalized to NULL. Orphan
 * session-scoped rules are dropped; every other row is kept. Shape is
 * inspected inside the write transaction so a concurrent migrator
 * cannot change the table between inspection and rebuild.
 */
function rebuildPermissionRulesWithSessionFk(db: DatabaseSync): void {
  // Inspect under the write lock: reading the table shape before BEGIN
  // IMMEDIATE would let another process migrate in between, and the
  // rebuild would then run against (or copy from) a shape it never saw.
  db.exec('BEGIN IMMEDIATE');
  try {
    const foreignKeys = db
      .prepare('PRAGMA foreign_key_list(permission_rules)')
      .all() as unknown as Array<{
      table: string;
      from: string;
    }>;
    const hasSessionFk = foreignKeys.some(
      (row) => row.table === 'sessions' && row.from === 'session_id',
    );
    const columns = db.prepare('PRAGMA table_info(permission_rules)').all() as unknown as Array<{
      name: string;
    }>;
    const hasWorkspacePath = columns.some((column) => column.name === 'workspace_path');
    if (hasSessionFk && hasWorkspacePath) {
      db.exec(
        "UPDATE permission_rules SET scope = 'global', session_id = NULL, workspace_path = NULL WHERE scope = 'project'",
      );
      db.exec('COMMIT');
      return;
    }
    const workspacePathExpr = hasWorkspacePath ? 'r.workspace_path' : 'NULL';
    db.exec(`
      CREATE TABLE permission_rules_new (
        id TEXT PRIMARY KEY,
        tool TEXT NOT NULL,
        pattern TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'global',
        session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        workspace_path TEXT,
        created_at TEXT NOT NULL
      );
    `);
    db.exec(`
      INSERT INTO permission_rules_new (id, tool, pattern, effect, scope, session_id, workspace_path, created_at)
      SELECT r.id, r.tool, r.pattern, r.effect,
        CASE WHEN r.scope = 'project' THEN 'global' ELSE r.scope END,
        CASE WHEN r.scope = 'session' AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = r.session_id)
          THEN r.session_id ELSE NULL END,
        CASE WHEN r.scope = 'workspace' THEN ${workspacePathExpr} ELSE NULL END,
        r.created_at
      FROM permission_rules r
      WHERE r.scope <> 'session'
        OR EXISTS (SELECT 1 FROM sessions s WHERE s.id = r.session_id);
    `);
    db.exec('DROP TABLE permission_rules');
    db.exec('ALTER TABLE permission_rules_new RENAME TO permission_rules');
    db.exec('CREATE INDEX IF NOT EXISTS idx_rules_tool ON permission_rules(tool)');
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the original migration error below.
      }
    }
    throw error;
  }
}

const SESSION_WORKSPACE_KIND_BACKFILL =
  "UPDATE sessions SET workspace_kind = 'project' WHERE workspace_kind = 'scratch' " +
  'AND (project_id IS NOT NULL OR workspace_path IS NOT NULL)';

/**
 * Runs the `workspace_kind` column addition and its backfill in a single
 * transaction so an interruption cannot leave the column committed without
 * its backfill. That backfill is idempotent and also reruns outside the
 * transaction, which heals databases already interrupted in that state.
 */
function execMigrationTransaction(db: DatabaseSync, statements: string[]): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const statement of statements) db.exec(statement);
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the original migration error below.
      }
    }
    throw error;
  }
}

/**
 * Trust-seed key for a stored path, or null to skip. Existing paths seed
 * only when already canonical (an alias must not bless itself or its
 * target); missing legacy paths keep the lexical key they rely on.
 */
function seedableStoredPath(stored: string): string | null {
  // A crafted blob in a TEXT column arrives as bytes, not a string:
  // it names no folder and must not abort seeding.
  if (typeof stored !== 'string' || stored === '') return null;
  const resolved = path.resolve(stored);
  const real = canonicalPathOrNull(resolved);
  if (real === null) return resolved;
  return real === resolved ? resolved : null;
}

/**
 * Seed key for an unrecorded legacy scratch row: only a real
 * non-symlink root may derive one, resolving to the expected entry
 * under that root, never a replacement target.
 */
function seedableManagedScratchPath(sessionId: string): string | null {
  const root = resolveWorkspacesRoot();
  if (!isRealWorkspaceRoot(root)) return null;
  const lexical = managedWorkspacePath(sessionId);
  const canonicalRoot = canonicalPathOrNull(root);
  if (canonicalRoot === null) return null;
  const expected = path.join(canonicalRoot, sessionId);
  const real = canonicalPathOrNull(lexical);
  // Missing folder: seed the canonical-root spelling, never the lexical
  // ancestor spelling, so the key still matches once the folder exists.
  if (real === null) return expected;
  return real === expected ? expected : null;
}

/** Creates missing tables and brings pre-provider databases up to date. */
export function migrate(db: DatabaseSync): void {
  db.exec(SCHEMA_SQL);

  const columns = db.prepare('PRAGMA table_info(sessions)').all() as unknown as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === 'provider_id')) {
    db.exec("ALTER TABLE sessions ADD COLUMN provider_id TEXT NOT NULL DEFAULT 'zai'");
  }
  if (!columns.some((column) => column.name === 'run_owner')) {
    db.exec('ALTER TABLE sessions ADD COLUMN run_owner TEXT');
  }
  // Existing sessions stay scratch (both columns stay NULL); only sessions
  // created against a project carry a project id and a folder snapshot.
  if (!columns.some((column) => column.name === 'project_id')) {
    db.exec('ALTER TABLE sessions ADD COLUMN project_id TEXT');
  }
  if (!columns.some((column) => column.name === 'workspace_path')) {
    db.exec('ALTER TABLE sessions ADD COLUMN workspace_path TEXT');
  }
  // Workspace ownership must survive unregistering the project: a detached
  // session whose folder happens to equal workspaces/<id> is still a
  // project folder and must never be deleted as managed scratch. Existing
  // rows with a project link or folder snapshot backfill as project rows;
  // scratch rows keep the default.
  if (!columns.some((column) => column.name === 'workspace_kind')) {
    execMigrationTransaction(db, [
      "ALTER TABLE sessions ADD COLUMN workspace_kind TEXT NOT NULL DEFAULT 'scratch'",
      SESSION_WORKSPACE_KIND_BACKFILL,
    ]);
  } else {
    db.exec(SESSION_WORKSPACE_KIND_BACKFILL);
  }
  // Scratch deletion binds to the folder identity recorded at creation
  // (canonical path plus bigint dev/ino as text): a retargeted workspaces
  // root must never redirect deletion to the replacement folder. Legacy
  // rows stay NULL until first resolution backfills them once. The shape
  // is re-read inside a write transaction so a concurrent migrator that
  // already added a column cannot fail startup with a duplicate column.
  db.exec('BEGIN IMMEDIATE');
  try {
    const lockedColumns = db.prepare('PRAGMA table_info(sessions)').all() as unknown as Array<{
      name: string;
    }>;
    for (const column of [
      'scratch_workspace_path',
      'scratch_workspace_dev',
      'scratch_workspace_ino',
      'scratch_workspace_birth_ns',
    ]) {
      if (!lockedColumns.some((entry) => entry.name === column)) {
        db.exec(`ALTER TABLE sessions ADD COLUMN ${column} TEXT`);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the original migration error below.
      }
    }
    throw error;
  }
  // Snapshots bind to the workspace they were captured in so a rewind can
  // refuse restoring folder A's files after the project moved to folder B.
  // Legacy rows stay NULL on purpose: the capture folder is unknown, and
  // assigning the session's current folder would silently turn an unknown
  // origin into the moved-to folder after a later rerun. Project-owned
  // unbound snapshots are refused by the rewind guard; scratch rows stay
  // NULL and derive the managed path at rewind time.
  const snapshotColumns = db.prepare('PRAGMA table_info(snapshots)').all() as unknown as Array<{
    name: string;
  }>;
  if (!snapshotColumns.some((column) => column.name === 'workspace_path')) {
    db.exec('ALTER TABLE snapshots ADD COLUMN workspace_path TEXT');
  }
  // After the column guards above: the index cannot be created by
  // SCHEMA_SQL on a pre-v4 table that lacks project_id yet.
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_workspace_path ON sessions(workspace_path);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_projects_path ON projects(path);');
  // Trust flipped to missing-row-untrusted at v7: seed once while
  // upgrading from before v7 (alias-safe helpers above); existing v7
  // databases get the repair instead. Inserts and the version marker
  // commit in the same transaction, re-read after BEGIN IMMEDIATE.
  {
    const seededAt = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const currentRow = db.prepare('PRAGMA user_version').get() as unknown as {
        user_version: number;
      };
      if (currentRow.user_version < 7) {
        const insertTrust = db.prepare(
          `INSERT OR IGNORE INTO workspace_trust (workspace_path, trusted, updated_at)
           VALUES (?, 1, ?)`,
        );
        // Insert failures are migration failures: they reach the outer
        // handler and roll the whole seeding transaction back.
        const seedStored = (stored: string): void => {
          const key = seedableStoredPath(stored);
          if (key !== null) insertTrust.run(key, seededAt);
        };
        for (const row of db
          .prepare(`SELECT path FROM projects WHERE path IS NOT NULL AND path <> ''`)
          .all() as unknown as Array<{ path: string }>) {
          seedStored(row.path);
        }
        for (const row of db
          .prepare(
            `SELECT workspace_path FROM sessions
             WHERE workspace_path IS NOT NULL AND workspace_path <> ''`,
          )
          .all() as unknown as Array<{ workspace_path: string }>) {
          seedStored(row.workspace_path);
        }
        // Scratch sessions carry no folder snapshot: seed the folder
        // recorded at creation when present (alias-checked like stored
        // paths); unrecorded legacy rows derive theirs through the
        // real-root-only derivation above, never through a retargeted
        // symlinked root.
        const scratchRows = db
          .prepare(
            `SELECT id, scratch_workspace_path FROM sessions WHERE workspace_kind = 'scratch'`,
          )
          .all() as unknown as Array<{ id: string; scratch_workspace_path: string | null }>;
        for (const row of scratchRows) {
          let key: string | null;
          try {
            key = row.scratch_workspace_path
              ? seedableStoredPath(row.scratch_workspace_path)
              : seedableManagedScratchPath(row.id);
          } catch {
            // An id with no derivable managed folder stays untrusted.
            continue;
          }
          if (key !== null) insertTrust.run(key, seededAt);
        }
      } else if (currentRow.user_version === 7) {
        repairV7TrustSeeds(db);
      }
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Preserve the original migration error below.
        }
      }
      throw error;
    }
  }
  rebuildPermissionRulesWithSessionFk(db);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
}

/**
 * Copies the database aside before a migration changes it. Runs only when an
 * existing database still carries an older schema version, so it is a
 * one-time safety net per upgrade rather than a copy on every boot.
 */
export function backupBeforeMigration(db: DatabaseSync, dbPath: string): void {
  if (dbPath === ':memory:') return;
  const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (Number(versionRow.user_version) >= SCHEMA_VERSION) return;
  const tables = db
    .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'")
    .get() as { n: number };
  if (Number(tables.n) === 0) return; // fresh file: nothing to preserve
  // Fold the WAL into the main file first so the copy is complete. A busy
  // checkpoint means another connection still holds the WAL open; copying
  // the main file alone would miss those frames, so refuse the migration
  // instead of backing up an incomplete database.
  const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as {
    busy?: number;
  };
  if (Number(checkpoint.busy ?? 0) === 1) {
    throw new Error(
      'Could not checkpoint the database WAL before the pre-migration backup; close other connections and restart.',
    );
  }
  const backupDir = path.join(path.dirname(dbPath), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(backupDir, `harness-${stamp}.db`);
  fs.copyFileSync(dbPath, target);
  console.warn(
    `[forge] backed up the database to ${target} before applying schema v${SCHEMA_VERSION}`,
  );
}
