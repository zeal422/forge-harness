import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Every vitest worker gets a throwaway data directory. A test that reaches a
 * `getStore()` default (for example an OAuth helper called without an explicit
 * store) then opens this per-worker file instead of the real on-disk database
 * under `<repo>/data` — which used to both write pending OAuth rows into the
 * real data file and race other workers for it, failing runs with
 * `database is locked` at the WAL pragma.
 *
 * Tests that need their own location (singletons, db-providers) set
 * `HARNESS_DATA` themselves and keep full control; `??=` never overrides them.
 */
process.env.HARNESS_DATA ??= fs.mkdtempSync(path.join(os.tmpdir(), 'forge-vitest-data-'));
