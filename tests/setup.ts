import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import { resetStoreForTests } from '@/lib/db';

/**
 * Every vitest worker gets a throwaway data directory. A test that reaches a
 * `getStore()` default (for example an OAuth helper called without an explicit
 * store) then opens this per-worker file instead of the real on-disk database
 * under `<repo>/data` — which used to both write pending OAuth rows into the
 * real data file and race other workers for it, failing runs with
 * `database is locked` at the WAL pragma.
 *
 * Tests that need their own location (singletons, db-providers) set
 * `HARNESS_DATA` themselves and keep full control; the cleanup below only
 * removes the directory this setup created. Clearing the env vars lets the
 * next test file in this worker create fresh directories instead of reusing
 * deleted paths. `HARNESS_WORKSPACES` gets the same treatment so Vercel-mode
 * tests resolve session workspaces under the temp root, not the shared
 * `/tmp/forge-workspaces` default.
 */
const createdHere = process.env.HARNESS_DATA === undefined;
const createdPath =
  process.env.HARNESS_DATA ?? fs.mkdtempSync(path.join(os.tmpdir(), 'forge-vitest-data-'));
process.env.HARNESS_DATA = createdPath;
const createdWorkspacesHere = process.env.HARNESS_WORKSPACES === undefined;
const createdWorkspacesPath = path.join(createdPath, 'workspaces');
if (createdWorkspacesHere) process.env.HARNESS_WORKSPACES = createdWorkspacesPath;

afterAll(() => {
  if (!createdHere) return;
  try {
    resetStoreForTests();
  } catch {
    // Already closed by the file's own teardown.
  }
  if (process.env.HARNESS_DATA === createdPath) delete process.env.HARNESS_DATA;
  if (createdWorkspacesHere && process.env.HARNESS_WORKSPACES === createdWorkspacesPath) {
    delete process.env.HARNESS_WORKSPACES;
  }
  fs.rmSync(createdPath, { recursive: true, force: true });
});
