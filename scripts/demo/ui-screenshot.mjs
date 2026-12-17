/**
 * Screenshots the running harness UI for review. Requires a session with tool
 * calls (bun run demo:seed creates one) and a reachable server.
 *
 * Configurable via environment:
 *   FORGE_BASE_URL  server to shoot (default http://127.0.0.1:3000)
 *   FORGE_SHOT_DIR  output directory (default ./artifacts)
 *
 * Usage: bun run demo:screenshot
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const base = process.env.FORGE_BASE_URL ?? 'http://127.0.0.1:3000';
const out = process.env.FORGE_SHOT_DIR ?? path.join(process.cwd(), 'artifacts');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1560, height: 980 },
    deviceScaleFactor: 2,
  });

  page.setDefaultTimeout(45_000);
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  // The shell auto-selects the first session; wait for a tool card to render.
  await page.waitForSelector('text=Shell', { timeout: 45_000 });
  await page.waitForTimeout(1200);

  // 1. Full app as it loads (Files tab is the default right panel).
  await page.screenshot({ path: `${out}/harness-ui-overview.png` });

  // 2. Right panel -> Todos tab: the plan/checklist card.
  await page.getByRole('button', { name: 'Todos', exact: true }).click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${out}/harness-ui-todos.png` });

  // 3. Expand the edit_file tool card to show the inline diff view.
  const editCard = page.locator('button', { hasText: 'Edit file' }).first();
  await editCard.click();
  await page.waitForTimeout(600);
  // Expand the first bash card too so both are visible in one shot.
  const shellCard = page.locator('button', { hasText: 'Shell' }).first();
  await shellCard.click();
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${out}/harness-ui-expanded.png` });

  // 4. Scroll the diff itself into view.
  await page.locator('text=CHANGES').first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/harness-ui-diff.png` });
} finally {
  try {
    await browser.close();
  } catch {
    // A close failure must not mask the screenshot error it follows.
  }
}
console.log('screenshots saved');
