#!/usr/bin/env node
/**
 * Architecture guard: keeps files small, keeps server code from importing UI,
 * and keeps the English-only convention honest. Run by `bun run verify`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();

const BUDGETS = [
  { root: 'lib', extensions: ['.ts'], maxLines: 450 },
  { root: 'components', extensions: ['.ts', '.tsx'], maxLines: 450 },
  { root: 'app', extensions: ['.ts', '.tsx'], maxLines: 300 },
  { root: 'tests', extensions: ['.ts'], maxLines: 800 },
  { root: 'e2e', extensions: ['.ts'], maxLines: 800 },
];

const SKIP_DIRS = new Set([
  'node_modules',
  '.next',
  '.git',
  'skills',
  'download',
  'upload',
  'tool-results',
]);

function walk(dir, extensions, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, extensions, files);
    else if (extensions.includes(path.extname(entry.name))) files.push(full);
  }
  return files;
}

const failures = [];
const largest = [];

for (const budget of BUDGETS) {
  const dir = path.join(ROOT, budget.root);
  if (!fs.existsSync(dir)) continue;
  for (const file of walk(dir, budget.extensions)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').length;
    const relative = path.relative(ROOT, file);
    largest.push({ file: relative, lines });
    if (lines > budget.maxLines) {
      failures.push(`${relative}: ${lines} lines (budget ${budget.maxLines})`);
    }
  }
}

// Server code must never reach into the React tree.
for (const file of walk(path.join(ROOT, 'lib'), ['.ts'])) {
  const source = fs.readFileSync(file, 'utf8');
  if (/from\s+['"](@\/components|\.\.?\/.*components)/.test(source)) {
    failures.push(`${path.relative(ROOT, file)}: lib code imports from components`);
  }
}

// The repository is English-only; catch translated comments or UI strings early.
const cjk = /[\u3400-\u4dbf\u4e00-\u9fff]/;
const textRoots = ['lib', 'components', 'app', 'tests', 'docs'];
for (const root of textRoots) {
  const dir = path.join(ROOT, root);
  if (!fs.existsSync(dir)) continue;
  for (const file of walk(dir, ['.ts', '.tsx', '.md'])) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      if (cjk.test(lines[index])) {
        failures.push(`${path.relative(ROOT, file)}:${index + 1}: contains CJK text`);
      }
    }
  }
}

// Secret-bearing files must never be tracked: a source archive or clone would
// ship them. Skipped silently outside a git checkout (e.g. exported snapshot).
const NEVER_TRACKED = ['.env', '.env.local', '.env.production', '.env*.local'];
try {
  const tracked = execFileSync('git', ['ls-files', '--', ...NEVER_TRACKED], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
    .split('\n')
    .filter(Boolean);
  for (const file of tracked) {
    failures.push(`${file}: secret-bearing file is tracked by git`);
  }
} catch {
  // No git available or not a repository: nothing to check.
}

largest.sort((a, b) => b.lines - a.lines);
console.log('Largest source files:');
for (const entry of largest.slice(0, 8)) {
  console.log(`  ${String(entry.lines).padStart(4)}  ${entry.file}`);
}

if (failures.length > 0) {
  console.error('\nArchitecture check failed:');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log('\nArchitecture check passed.');
