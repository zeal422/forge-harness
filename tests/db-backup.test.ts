import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HarnessStore } from '@/lib/db';
import { SCHEMA_VERSION } from '@/lib/db/schema';

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-backup-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('pre-migration database backup', () => {
  it('backs up an existing database once before applying the current schema', () => {
    const dbPath = path.join(dir, 'upgrade.db');
    // A pre-versioning database: real tables, user_version still 0.
    const old = new DatabaseSync(dbPath);
    old.exec(
      "CREATE TABLE legacy_marker (value TEXT); INSERT INTO legacy_marker VALUES ('keep-me');",
    );
    old.close();

    const upgrading = new HarnessStore(dbPath);
    upgrading.close();

    const backupDir = path.join(dir, 'backups');
    // Opening a WAL-mode backup materializes -wal/-shm sidecars next to it;
    // only the .db files are the backups themselves.
    const backupFiles = () => fs.readdirSync(backupDir).filter((name) => name.endsWith('.db'));
    expect(backupFiles()).toHaveLength(1);
    const backupPath = path.join(backupDir, backupFiles()[0]!);
    const backup = new DatabaseSync(backupPath, { readOnly: true });
    const row = backup.prepare('SELECT value FROM legacy_marker').get() as { value: string };
    expect(row.value).toBe('keep-me');
    backup.close();

    // The migrated database now carries the current version, so a second open
    // must not pile up another backup.
    const reopened = new HarnessStore(dbPath);
    expect(reopened.schemaApplied()).toBe(SCHEMA_VERSION);
    reopened.close();
    expect(backupFiles()).toHaveLength(1);
  });

  it('does not back up a fresh database with nothing to preserve', () => {
    const freshDir = path.join(dir, 'fresh');
    const store = new HarnessStore(path.join(freshDir, 'harness.db'));
    store.close();
    expect(fs.existsSync(path.join(freshDir, 'backups'))).toBe(false);
  });
});
