import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/**
 * Visual and accessibility baselines. The behavioral suite covers what the UI
 * does; these tests pin how it looks at desktop and narrow widths and keep the
 * markup accessible, catching the class of regressions that color assertions
 * were previously covering by hand.
 */

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'narrow', width: 390, height: 844 },
];

test.describe('visual and accessibility coverage', () => {
  for (const viewport of VIEWPORTS) {
    test(`home layout matches the baseline (${viewport.name})`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/');
      // Wait out the boot screen first: interacting before the shell renders
      // would click into the void (the sidebar and the mobile-drawer trigger
      // do not exist yet).
      await page.getByPlaceholder('Describe a coding task').waitFor();
      // The working folder is always named in the header subtitle: the
      // workspaces root with no session, or the session's folder (project
      // path or managed scratch path) once one is auto-selected.
      const workspaceRoot = await page.evaluate(async () => {
        const config = (await (await fetch('/api/config')).json()) as { workspaceRoot: string };
        return config.workspaceRoot;
      });
      await expect(page.locator('header')).toContainText(/\/(tmp|home)\//);
      // Deterministic empty state: other workers leave sessions in the shared
      // database and the shell auto-selects the newest one, so start a fresh
      // session instead of screenshotting whatever transcript happens to be
      // on screen.
      const newSession = page.getByRole('button', { name: 'New session', exact: true });
      // Register both waiters before clicking so a fast create dispatch is
      // never missed; the picker races the POST request itself.
      const start = page.getByRole('button', { name: 'Start session' });
      const pickerPromise = start
        .waitFor({ state: 'visible', timeout: 20000 })
        .then(() => true)
        .catch(() => false);
      const createdPromise = page
        .waitForRequest(
          (request) => request.url().endsWith('/api/sessions') && request.method() === 'POST',
          { timeout: 20000 },
        )
        .then(() => 'created' as const)
        .catch(() => 'timeout' as const);
      if (await newSession.isVisible()) {
        await newSession.click();
      } else {
        // Narrow layout: the create button lives in the sessions drawer.
        await page.locator('button[title="Sessions"]').click();
        await newSession.click();
      }
      await page.getByPlaceholder('Describe a coding task').waitFor();
      // Other workers may have registered a project in the shared database;
      // the picker then opens first, and scratch keeps this shot deterministic.
      const pickerShown = await Promise.race([pickerPromise, createdPromise]);
      if (pickerShown === true) {
        await page.getByRole('radio', { name: /No project/ }).click();
        await start.click();
      } else if ((pickerShown === 'created' ? pickerShown : await createdPromise) !== 'created') {
        throw new Error(
          'New session neither showed the project picker nor dispatched a create request.',
        );
      }
      // The drawer closes only after creation is accepted; wait for it so
      // the single-aside assertion below does not race the close.
      await expect(page.locator('div.fixed.inset-0')).toHaveCount(0);
      // Desktop lands typing focus in the composer, and the footer chip
      // names the new session's folder under the workspaces root.
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? ''))
        .toBe('composer-input');
      if (viewport.width >= 640) {
        await expect(page.locator(`span[title^="${workspaceRoot}"]`)).toBeVisible();
      }
      // The Sessions sidebar must render real content: a blank or solid-fill
      // aside (the "pink bar" incident, where a Playwright mask leaking into an
      // evidence screenshot looked exactly like broken app chrome) has to
      // fail here, not in front of a user.
      await expect(page.locator('aside[aria-label="Sessions"]')).toContainText('New session');
      // Under parallel load the screenshot can catch the entrance animation
      // mid-flight (text offset a few pixels from its rest position), so
      // freeze motion in-page and wait for the settled context meter before
      // capturing. The screenshot option alone raced the first paint.
      await page.addStyleTag({
        content: '* { animation: none !important; transition: none !important; }',
      });
      await expect(page.locator('main')).toContainText('Context 0% used');
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      // Workspace paths carry the per-run e2e temp root and session id;
      // pin them to a fixed spelling so the baseline is deterministic
      // while the chips keep their real layout.
      await page.evaluate((root) => {
        const norm = (text: string) =>
          text
            .split(root)
            .join('/tmp/forge-workspaces')
            .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'session-id');
        document.querySelectorAll('[title]').forEach((el) => {
          const title = el.getAttribute('title') ?? '';
          if (!title.includes(root)) return;
          el.setAttribute('title', norm(title));
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let node = walker.nextNode();
          while (node) {
            node.textContent = norm(node.textContent ?? '');
            node = walker.nextNode();
          }
        });
      }, workspaceRoot);
      // The Next dev build-activity pill overlays the footer while other
      // parallel workers trigger on-demand route compilation; wait for it
      // to clear so the capture is deterministic.
      await expect(page.getByText('Compiling', { exact: false })).toBeHidden({ timeout: 30_000 });
      // Park the pointer off every hoverable element so suggestion-arrow
      // hover paint cannot race the capture.
      await page.mouse.move(5, 5);
      // Screenshot the main chat region, not the whole page: the sidebar's
      // session list and the right-hand workspace panel reflect whatever the
      // shared e2e database happens to contain, while the chat column with
      // its composer and context meter is deterministic per fresh session.
      // Region screenshots also mean no element masks are ever needed. A
      // default Playwright mask paints solid magenta, which reads as a broken
      // UI when the shot is shared as evidence.
      await expect(page.locator('main')).toHaveScreenshot(`home-${viewport.name}.png`, {
        animations: 'disabled',
        caret: 'hide',
        // The retry window absorbs a compile that starts right after the
        // pill-clear wait above: later captures in the window are clean.
        timeout: 30_000,
      });
    });

    test(`home has no accessibility violations (${viewport.name})`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/');
      await page.getByPlaceholder('Describe a coding task').waitFor();
      const results = await new AxeBuilder({ page }).analyze();
      const summary = results.violations
        .map((violation) => `${violation.id}: ${violation.nodes.length} node(s)`)
        .join(', ');
      expect(results.violations, `axe violations: ${summary}`).toEqual([]);
    });
  }
});
