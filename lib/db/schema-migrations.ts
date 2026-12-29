import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { SCHEMA_VERSION } from './schema';

/**
 * Schema v9 rebuilds oauth_pending for device/loopback flows:
 * redirect and device rows share one table, expiry is absolute, and the
 * PKCE fields become nullable because device flows have neither. Existing
 * rows carry over as redirect flows with a null expiry, which readers
 * treat as the legacy created_at + TTL fallback. The shape is inspected
 * inside the write transaction so a concurrent migrator cannot change
 * the table between inspection and rebuild.
 */
export function rebuildOAuthPendingV9(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = db.prepare('PRAGMA table_info(oauth_pending)').all() as unknown as Array<{
      name: string;
    }>;
    if (!columns.some((column) => column.name === 'flow_kind')) {
      db.exec(`
        CREATE TABLE oauth_pending_v9 (
          state TEXT PRIMARY KEY,
          provider_id TEXT NOT NULL,
          code_verifier TEXT,
          redirect_uri TEXT,
          created_at INTEGER NOT NULL,
          flow_kind TEXT NOT NULL DEFAULT 'redirect',
          app_origin TEXT,
          device_code TEXT,
          interval_ms INTEGER,
          expires_at INTEGER
        )`);
      db.exec(`
        INSERT INTO oauth_pending_v9 (state, provider_id, code_verifier, redirect_uri, created_at)
        SELECT state, provider_id, code_verifier, redirect_uri, created_at FROM oauth_pending`);
      db.exec('DROP TABLE oauth_pending');
      db.exec('ALTER TABLE oauth_pending_v9 RENAME TO oauth_pending');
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
