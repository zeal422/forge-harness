import type { DatabaseSync } from 'node:sqlite';

/** Bump when SCHEMA_SQL or a migration step changes shape; drives pre-migration backups. */
export const SCHEMA_VERSION = 2;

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
    session_id TEXT,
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
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
}
