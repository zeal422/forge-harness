import type { DatabaseSync } from 'node:sqlite';

/** Bump when SCHEMA_SQL or a migration step changes shape; drives pre-migration backups. */
export const SCHEMA_VERSION = 3;

export const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'idle',
    model TEXT NOT NULL DEFAULT 'glm-4-plus',
    provider_id TEXT NOT NULL DEFAULT 'zai',
    permission_mode TEXT NOT NULL DEFAULT 'default',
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
    scope TEXT NOT NULL DEFAULT 'project',
    session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS snapshots (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    files_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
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
 * Rebuilds a pre-FK permission_rules table (created before schema v3,
 * where CREATE TABLE IF NOT EXISTS never adds the constraint) with the
 * cascading session foreign key. Orphan policy: session-scoped rules
 * whose session no longer exists are dropped (they can never apply
 * again), project-scoped rules are kept with session_id normalized to
 * NULL, and session-scoped rules with a valid session keep their
 * reference. Fresh tables already carry the FK and are left untouched.
 */
function rebuildPermissionRulesWithSessionFk(db: DatabaseSync): void {
  const foreignKeys = db
    .prepare('PRAGMA foreign_key_list(permission_rules)')
    .all() as unknown as Array<{
    table: string;
    from: string;
  }>;
  if (foreignKeys.some((row) => row.table === 'sessions' && row.from === 'session_id')) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE permission_rules_new (
        id TEXT PRIMARY KEY,
        tool TEXT NOT NULL,
        pattern TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'project',
        session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL
      );
    `);
    db.exec(`
      INSERT INTO permission_rules_new (id, tool, pattern, effect, scope, session_id, created_at)
      SELECT r.id, r.tool, r.pattern, r.effect, r.scope,
        CASE WHEN r.scope = 'session' AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = r.session_id)
          THEN r.session_id ELSE NULL END,
        r.created_at
      FROM permission_rules r
      WHERE r.scope = 'project'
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
  rebuildPermissionRulesWithSessionFk(db);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
}
