/**
 * Compares the per-file coverage tables printed by two vitest runs and lists
 * files whose BRANCH percentage moved. The text reporter truncates long file
 * names, so rows are keyed by the printed name plus uncovered-lines column.
 *
 * Usage: node scripts/coverage-table-diff.mjs run-a.log run-b.log
 */
import fs from 'node:fs';

function parseTable(file) {
  const rows = new Map();
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (const line of lines) {
    const match = line.match(/^\s+(\S.*?\.ts)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|/);
    if (!match) continue;
    const [, name, stmts, branch] = match;
    rows.set(`${name}|${line.includes('|') ? line.split('|').pop().trim() : ''}`, {
      name,
      stmts: Number(stmts),
      branch: Number(branch),
    });
  }
  return rows;
}

const a = parseTable(process.argv[2]);
const b = parseTable(process.argv[3]);
for (const [key, rowA] of a) {
  const rowB = b.get(key);
  if (!rowB) continue;
  if (rowA.branch !== rowB.branch || rowA.stmts !== rowB.stmts) {
    console.log(
      `${rowA.name}: stmts ${rowA.stmts}->${rowB.stmts} branch ${rowA.branch}->${rowB.branch}`,
    );
  }
}
