/**
 * Lists every uncovered branch in a coverage-final.json, grouped by file,
 * with line numbers — the worklist for closing coverage gaps.
 *
 * Usage: node scripts/coverage-gaps.mjs [coverage/coverage-final.json]
 */
import fs from 'node:fs';

const file = process.argv[2] ?? 'coverage/coverage-final.json';
const cov = JSON.parse(fs.readFileSync(file, 'utf8'));

const rows = [];
for (const [path, data] of Object.entries(cov)) {
  for (const [id, meta] of Object.entries(data.branchMap ?? {})) {
    const counts = data.b?.[id] ?? [];
    counts.forEach((count, index) => {
      if (count > 0) return;
      const loc = meta.locations?.[index];
      rows.push({
        file: path.replace(/^.*\/my-project\//, ''),
        line: loc?.start?.line ?? '?',
        type: meta.type,
        id: `${id}[${index}]`,
      });
    });
  }
}

const byFile = new Map();
for (const row of rows) {
  if (!byFile.has(row.file)) byFile.set(row.file, []);
  byFile.get(row.file).push(row);
}

console.log(`uncovered branches: ${rows.length}`);
for (const [name, items] of [...byFile].sort((a, b) => b[1].length - a[1].length)) {
  const lines = [...new Set(items.map((item) => item.line))].sort((a, b) => a - b);
  console.log(`${String(items.length).padStart(3)}  ${name}  lines ${lines.join(',')}`);
}
