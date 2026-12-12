/**
 * Reproduces the `database is locked` race the reviewer saw in full parallel
 * vitest runs. Workers do exactly what HarnessStore's constructor does when a
 * test calls an OAuth helper without a store: open the shared on-disk file and
 * run the WAL pragma before busy_timeout is configured.
 *
 * Usage: node scripts/repro-db-lock.mjs [workers] [rounds]
 */
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const workers = Number(process.argv[2] ?? 12);
const rounds = Number(process.argv[3] ?? 20);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-lock-'));
const dbPath = path.join(dir, 'harness.db');

const childSrc = `
const { DatabaseSync } = require('node:sqlite');
const dbPath = process.argv[2];
try {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT);');
  db.close();
  console.log('ok');
} catch (err) {
  console.log(err.message);
  process.exit(1);
}
`;
const childPath = path.join(dir, 'child.cjs');
fs.writeFileSync(childPath, childSrc);

const holderSrc = `
const { DatabaseSync } = require('node:sqlite');
const dbPath = process.argv[2];
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT);');
// Behave like the live server: periodic writes between other processes' cold opens.
const iv = setInterval(() => {
  try {
    db.exec("INSERT INTO t (v) VALUES ('w');");
    db.exec('DELETE FROM t WHERE v = \'w\';');
  } catch {}
}, 40);
setTimeout(() => { clearInterval(iv); db.close(); }, Number(process.argv[3]));
`;
const holderPath = path.join(dir, 'holder.cjs');
fs.writeFileSync(holderPath, holderSrc);

let locked = 0;
let ok = 0;
const messages = new Set();
for (let round = 0; round < rounds; round += 1) {
  // Start the holder in the background, then race workers against it.
  const { spawn } = await import('node:child_process');
  const bg = spawn('node', [holderPath, dbPath, '1200'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 120));
  const results = await Promise.all(
    Array.from(
      { length: workers },
      () =>
        new Promise((resolve) => {
          const child = spawn('node', [childPath, dbPath]);
          let out = '';
          child.stdout.on('data', (d) => {
            out += d;
          });
          child.on('close', () => resolve(out.trim()));
          child.on('error', () => resolve('spawn error'));
        }),
    ),
  );
  bg.kill();
  for (const r of results) {
    if (r === 'ok') ok += 1;
    else {
      locked += 1;
      messages.add(r.split('\n')[0]);
    }
  }
}

console.log(`workers=${workers} rounds=${rounds}`);
console.log(`cold opens ok: ${ok}`);
console.log(`cold opens failed: ${locked}`);
for (const m of messages) console.log(`  error: ${m}`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(locked > 0 ? 1 : 0);
