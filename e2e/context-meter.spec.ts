import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

/**
 * Context pill and popover, exercised against real imported sessions.
 * The session list is mocked to serve only this test's imported session
 * so boot auto-load and polling can never substitute another worker's
 * session on the shared parallel server.
 */

const createdSessionIds: string[] = [];

interface ImportedMessage {
  role: 'user' | 'assistant';
  content: string;
  toolCalls?: Array<Record<string, unknown>>;
}

async function importSession(
  page: Page,
  request: APIRequestContext,
  messages: ImportedMessage[],
  options: { stripModelWindows?: boolean } = {},
): Promise<string> {
  const title = `Context meter ${Date.now()} ${Math.random().toString(36).slice(2, 8)}`;
  const imported = await request.post('/api/sessions/import', {
    data: {
      format: 'forge-session',
      version: 1,
      session: { title, model: 'qwen-3.8-27b', providerId: 'cerebras' },
      messages,
      todos: [],
    },
  });
  expect(imported.ok()).toBeTruthy();
  const body = (await imported.json()) as { session: Record<string, unknown> & { id: string } };
  createdSessionIds.push(body.session.id);

  await page.route('**/api/sessions', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 200, json: { sessions: [body.session] } });
  });
  if (options.stripModelWindows) {
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      const config = (await response.json()) as {
        providers: Array<{ models: Array<{ contextWindow?: number }> }>;
      };
      for (const provider of config.providers) {
        for (const model of provider.models) delete model.contextWindow;
      }
      await route.fulfill({ response, json: config });
    });
  }
  await page.goto('/');
  return body.session.id;
}

/** Small fixture: 63 estimated tokens (28 user + 7 assistant + 16 calls + 12 results). */
const SMALL_MESSAGES: ImportedMessage[] = [
  {
    role: 'user',
    content:
      '<context-summary>\nEarlier work: fixed the e2e accent flake and shipped the doctor command.\n</context-summary>',
  },
  {
    role: 'assistant',
    content: 'Continuing from the summary.',
    toolCalls: [
      {
        tool: 'bash',
        args: { command: 'bun run verify' },
        status: 'success',
        result: 'All checks passed.',
        data: null,
        durationMs: 1250,
      },
      {
        tool: 'read_file',
        args: { path: 'notes.txt' },
        status: 'error',
        result: 'Tool error: file not found.',
        data: null,
        durationMs: 30,
      },
    ],
  },
];

test.afterAll(async ({ request }) => {
  for (const id of createdSessionIds) {
    await request.delete(`/api/sessions/${id}`).catch(() => undefined);
  }
});

test('pill opens by click and keyboard, closes by Escape and outside click, focus returns', async ({
  page,
  request,
}) => {
  await importSession(page, request, SMALL_MESSAGES);
  await expect(page.getByText('Continuing from the summary.')).toBeVisible();

  const trigger = page.getByRole('button', { name: /Context \d+% used/ });
  await expect(trigger).toContainText('Context 0% used · ~63');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');

  const dialog = page.getByRole('dialog', { name: 'Context window' });
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('History before compaction');
  await expect(dialog).toContainText('/ ~40.0k tokens · 0% used');
  await expect(dialog).toContainText('/ 128.0k tokens · 0% used');
  await expect(dialog).toContainText('User messages');
  await expect(dialog).toContainText('~28');
  await expect(dialog.getByText('~7')).toBeVisible();
  await expect(dialog).toContainText('~16');
  await expect(dialog).toContainText('~12');

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(trigger).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Space');
  await expect(dialog).toBeHidden();

  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await page.mouse.click(16, 16);
  await expect(dialog).toBeHidden();

  // Activating the close button by keyboard returns focus to the trigger
  // instead of dropping it to the body when the button unmounts.
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await page.getByRole('button', { name: 'Close context details' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('unknown model window stays honest in the popover', async ({ page, request }) => {
  await importSession(page, request, SMALL_MESSAGES, { stripModelWindows: true });
  await expect(page.getByText('Continuing from the summary.')).toBeVisible();

  const trigger = page.getByRole('button', { name: /Context \d+% used/ });
  await expect(trigger).toContainText('Context 0% used');
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Context window' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('no documented context window');
  await expect(dialog).toContainText('History before compaction');
});

test('over-budget history shows a raw percent above 100', async ({ page, request }) => {
  const big = 'x'.repeat(42_500);
  await importSession(page, request, [
    { role: 'user', content: big },
    { role: 'user', content: big },
    { role: 'user', content: big },
    { role: 'user', content: big },
  ]);
  const trigger = page.getByRole('button', { name: /Context \d+% used/ });
  await expect(trigger).toContainText('Context 106% used · ~42.5k');
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Context window' });
  await expect(dialog).toContainText('106% used');
  await expect(dialog).toContainText(
    'Over by ~2.5k tokens. Forge will compact older history before the next run.',
  );
});

test('run panel delete uses the themed confirmation', async ({ page, request }) => {
  const nativeDialogs: string[] = [];
  page.on('dialog', (dialog) => void nativeDialogs.push(dialog.message()));
  await importSession(page, request, SMALL_MESSAGES);
  await expect(page.getByText('Continuing from the summary.')).toBeVisible();

  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('Delete session');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  // Backdrop dismissal returns focus to the originating Delete button.
  await page.mouse.click(8, 8);
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await dialog.getByRole('button', { name: 'Delete session' }).click();
  await expect(page.getByText('Continuing from the summary.')).toBeHidden();
  expect(nativeDialogs).toEqual([]);
});

test('Escape closes a keyboard-opened picker above the popover first', async ({
  page,
  request,
}) => {
  await importSession(page, request, SMALL_MESSAGES);
  await expect(page.getByText('Continuing from the summary.')).toBeVisible();
  const trigger = page.getByRole('button', { name: /Context \d+% used/ });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Context window' });
  await expect(dialog).toBeVisible();

  // Opening the picker by keyboard (no pointer event to close the
  // popover) layers it above; Escape must close only the picker first.
  await page.keyboard.press('Control+K');
  const picker = page.getByRole('dialog', { name: /choose a project/i });
  await expect(picker).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('popover fits a 390px viewport with no axe violations', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await importSession(page, request, SMALL_MESSAGES);
  await expect(page.getByText('Continuing from the summary.')).toBeVisible();

  const trigger = page.getByRole('button', { name: /Context \d+% used/ });
  await expect(trigger).toBeVisible();
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Context window' });
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(391);
  const horizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(horizontalOverflow).toBeLessThanOrEqual(0);

  const results = await new AxeBuilder({ page }).analyze();
  const summary = results.violations
    .map((violation) => `${violation.id}: ${violation.nodes.length} node(s)`)
    .join('; ');
  expect(results.violations, `axe violations: ${summary}`).toEqual([]);
});

test('popover fits a short 390x500 viewport', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 500 });
  await importSession(page, request, SMALL_MESSAGES);
  await expect(page.getByText('Continuing from the summary.')).toBeVisible();

  const trigger = page.getByRole('button', { name: /Context \d+% used/ });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Context window' });
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(391);
  expect(box!.y + box!.height).toBeLessThanOrEqual(501);

  // Even shorter: the measured cap keeps the panel top at the clearance
  // (the resize measurement settles asynchronously, so poll for it).
  await page.setViewportSize({ width: 390, height: 400 });
  await expect.poll(async () => (await dialog.boundingBox())?.y ?? -1).toBeGreaterThanOrEqual(0);
  await expect(dialog.getByText('Context window', { exact: true })).toBeVisible();
});

test('long workspace path keeps path and pill on the single footer row', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await importSession(page, request, SMALL_MESSAGES);
  await expect(page.getByText('Continuing from the summary.')).toBeVisible();

  // Composer selects are md height, aligned with Attach/Send at 36px.
  const providerTrigger = page.locator('button[aria-haspopup="listbox"][aria-label$="Provider"]');
  const providerBox = await providerTrigger.boundingBox();
  expect(providerBox?.height).toBe(36);

  // The footer hint copy is gone: no second row under the pill.
  await expect(page.getByText(/help for commands/)).toHaveCount(0);
  await expect(page.getByText(/Review approvals before allowing/)).toHaveCount(0);

  const geometry = await page.evaluate(() => {
    const textarea = document.querySelector('[data-testid="composer-input"]')!;
    const textareaBottom = textarea.getBoundingClientRect().bottom;
    const chip = [...document.querySelectorAll<HTMLElement>('span[title]')]
      .map((el) => ({ el, rect: el.getBoundingClientRect() }))
      .find(({ rect }) => rect.y >= textareaBottom && rect.height > 0);
    const pillEl = document.querySelector('button[aria-label^="Context "]')!;
    const pill = pillEl.getBoundingClientRect();
    const footer = pillEl.parentElement!.parentElement!.getBoundingClientRect();
    return {
      chipCenter: chip ? (chip.rect.top + chip.rect.bottom) / 2 : null,
      pillCenter: (pill.top + pill.bottom) / 2,
      pillHeight: pill.height,
      footerHeight: footer.height,
    };
  });
  expect(geometry.chipCenter).not.toBeNull();
  // Path chip and pill share the one footer row despite the long e2e
  // workspace path (chip content is shorter than the pill, so compare
  // centers), and the footer is no taller than the pill itself.
  expect(Math.abs(geometry.chipCenter! - geometry.pillCenter)).toBeLessThanOrEqual(2);
  expect(geometry.footerHeight).toBeLessThanOrEqual(geometry.pillHeight + 2);
});
