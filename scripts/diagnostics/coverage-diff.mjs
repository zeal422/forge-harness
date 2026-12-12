/**
 * Diffs two coverage-final.json files (istanbul format emitted by the v8
 * provider) branch by branch and prints every branch whose covered status
 * differs. Used to chase run-to-run coverage noise on identical code.
 *
 * Usage: node scripts/coverage-diff.mjs a.json b.json
 */
import fs from 'node:fs';

const a = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const b = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));

let flipped = 0;
const files = new Set([...Object.keys(a), ...Object.keys(b)]);
for (const file of [...files].sort()) {
  const fa = a[file];
  const fb = b[file];
  if (!fa || !fb) {
    console.log(`${file}: only in ${fa ? 'A' : 'B'}`);
    flipped += 1;
    continue;
  }
  const branchA = fa.branchMap ?? {};
  const branchB = fb.branchMap ?? {};
  const keys = new Set([...Object.keys(branchA), ...Object.keys(branchB)]);
  for (const key of keys) {
    const countsA = fa.b?.[key] ?? [];
    const countsB = fb.b?.[key] ?? [];
    const len = Math.max(countsA.length, countsB.length);
    for (let i = 0; i < len; i += 1) {
      const coveredA = (countsA[i] ?? 0) > 0;
      const coveredB = (countsB[i] ?? 0) > 0;
      if (coveredA !== coveredB) {
        flipped += 1;
        const loc = (branchA[key] ?? branchB[key])?.locations?.[i];
        const where = loc ? `line ${loc.start.line}` : 'unknown location';
        console.log(`${file}: branch ${key}[${i}] (${where}) covered A=${coveredA} B=${coveredB}`);
      }
    }
  }
}
console.log(`flipped branches: ${flipped}`);
