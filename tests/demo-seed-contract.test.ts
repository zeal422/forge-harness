import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

/**
 * The demo seeder executes the schema extracted from lib/db/schema.ts instead
 * of a hand-copied duplicate. This contract pins the extraction so a formatting
 * change to schema.ts cannot silently leave the seeder with no schema.
 */
describe('demo seeder schema contract', () => {
  it('extracts the real SCHEMA_SQL and can create the harness tables from it', () => {
    const seeder = readFileSync('scripts/demo/seed.mjs', 'utf8');
    expect(seeder).toContain("new URL('../../lib/db/schema.ts', import.meta.url)");

    const schemaSource = readFileSync('lib/db/schema.ts', 'utf8');
    const match = schemaSource.match(/export const SCHEMA_SQL = `([\s\S]*?)`;/);
    expect(match).not.toBeNull();

    const sql = match?.[1];
    expect(sql).toBeTruthy();
    const db = new DatabaseSync(':memory:');
    db.exec(sql!);
    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as unknown as Array<{ name: string }>
    ).map((row) => row.name);
    expect(tables).toEqual(
      expect.arrayContaining([
        'sessions',
        'messages',
        'tool_calls',
        'provider_credentials',
        'permission_rules',
        'snapshots',
        'oauth_pending',
      ]),
    );
    db.close();
  });

  it('seeds through the same path resolution as the app', () => {
    const seeder = readFileSync('scripts/demo/seed.mjs', 'utf8');
    expect(seeder).toContain('process.env.HARNESS_DB');
    expect(seeder).toContain('process.env.HARNESS_DATA');
  });
});
