/**
 * Ground-truth probe for the "pink bar" report: boots the real app against a
 * fresh data directory, photographs the full UI unmasked at the same viewport
 * the report used, and prints what the Sessions sidebar actually renders.
 *
 * The pink bar in the stale evidence image was a Playwright screenshot mask
 * (default maskColor #FF00FF), not app chrome; this probe is the proof.
 *
 * Usage: node scripts/diagnostics/sidebar-truth.mjs [baseUrl]
 * Env:   PLAYWRIGHT_EXECUTABLE_PATH to pin the Chromium binary.
 */
import { chromium } from 'playwright';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = process.cwd();
const base = process.argv[2] ?? 'http://127.0.0.1:3000';
const dataDir = path.join(root, '.tmp-truth-data');
const wsDir = path.join(root, '.tmp-truth-workspaces');
const outDir = path.join(root, 'artifacts');
mkdirSync(outDir, { recursive: true });

for (const dir of [dataDir, wsDir]) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

// Fresh data dir: the sidebar must render from a real, empty database — no
// leftover sessions from earlier runs to muddy the evidence.
const server = spawn('bun', ['run', 'dev'], {
  cwd: root,
  env: { ...process.env, HARNESS_DATA: dataDir, HARNESS_WORKSPACES: wsDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', () => {});
server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

async function waitForServer() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(new URL('/api/health', base));
      if (res.ok) {
        const body = await res.json();
        if (body.ok && body.db) return body;
      }
    } catch {
      // server not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('server did not become healthy in 60s');
}

try {
  const health = await waitForServer();
  console.log('health:', JSON.stringify(health));

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined,
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.getByPlaceholder('Describe a coding task').waitFor({ timeout: 45_000 });

  const newSession = page.getByRole('button', { name: 'New session', exact: true });
  if (await newSession.isVisible()) await newSession.click();
  await page.getByPlaceholder('Describe a coding task').waitFor();
  await page.waitForTimeout(1000);

  const shot = path.join(outDir, 'sidebar-truth-desktop.png');
  await page.screenshot({ path: shot }); // unmasked, full viewport
  console.log('screenshot:', shot);

  const aside = page.locator('aside[aria-label="Sessions"]');
  const asideText = (await aside.innerText()).replace(/\s+/g, ' ').trim();
  console.log('aside-text:', asideText.slice(0, 200) || '(empty)');
  const asideBg = await aside.evaluate((el) => getComputedStyle(el).backgroundColor);
  console.log('aside-background:', asideBg);

  await browser.close();
} finally {
  server.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 1500));
  server.kill('SIGKILL');
}
console.log('done');
