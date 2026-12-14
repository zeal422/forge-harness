import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

/** Sessions this suite created on the server, deleted again in afterAll. */
const createdSessionIds: string[] = [];

async function createViaApi(
  request: APIRequestContext,
  title: string,
): Promise<{ id: string; title: string }> {
  const response = await request.post('/api/sessions', { data: { title } });
  expect(response.status()).toBe(201);
  const body = (await response.json()) as { session: { id: string; title: string } };
  createdSessionIds.push(body.session.id);
  return body.session;
}

async function selectSessionByTitle(page: Page, title: string): Promise<void> {
  await page.locator(`button:has-text("${title}")`).first().click();
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
});

test.afterAll(async ({ request }) => {
  for (const id of createdSessionIds) {
    await request.delete(`/api/sessions/${id}`).catch(() => undefined);
  }
});

test('a send that fails before persisting shows the error and restores the draft', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `Send fail ${Date.now()}`);
  await page.route(`**/api/sessions/*/messages`, (route) =>
    route.fulfill({ status: 500, json: { error: 'No credentials for Z.AI (test).' } }),
  );
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);
  const composer = page.locator('textarea');
  await composer.fill('hello failure');
  await composer.press('Enter');

  await expect(
    page.locator('[role="alert"]:has-text("No credentials for Z.AI (test).")'),
  ).toBeVisible();
  await expect(composer).toHaveValue('hello failure');
});

test('composer drafts stay scoped to their session', async ({ page, request }) => {
  const stamp = Date.now();
  const a = await createViaApi(request, `Draft A ${stamp}`);
  const b = await createViaApi(request, `Draft B ${stamp}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();

  const composer = page.locator('textarea');
  await selectSessionByTitle(page, a.title);
  await composer.fill('draft for A');

  await selectSessionByTitle(page, b.title);
  await expect(composer).toHaveValue('');

  await selectSessionByTitle(page, a.title);
  await expect(composer).toHaveValue('draft for A');
});

test('sidebar delete asks for confirmation before deleting', async ({ page, request }) => {
  const stamp = Date.now();
  const session = await createViaApi(request, `Delete me ${stamp}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();

  const trash = page.getByRole('button', { name: `Delete ${session.title}` });
  await expect(trash).toBeAttached();
  // The trash button is hover-revealed (opacity 0 until row hover), which
  // fights click actionability, so dispatch the click on the element.
  const clickTrash = async () => {
    await expect(trash).toBeAttached();
    await trash.dispatchEvent('click');
  };

  // Respond to confirms from a page handler so the synchronous dialog
  // cannot deadlock against the click that opened it.
  const dialogMessages: string[] = [];
  let respondAccept = false;
  page.on('dialog', async (dialog) => {
    dialogMessages.push(dialog.message());
    if (respondAccept) await dialog.accept();
    else await dialog.dismiss();
  });

  await clickTrash();
  await expect.poll(() => dialogMessages.length).toBe(1);
  expect(dialogMessages[0]).toContain(session.title);
  await expect(trash).toBeVisible();

  respondAccept = true;
  await clickTrash();
  await expect
    .poll(async () => page.getByRole('button', { name: `Delete ${session.title}` }).count())
    .toBe(0);
});

test('a failed session load shows an alert with retry instead of an empty state', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `Load fail ${Date.now()}`);
  let failing = true;
  await page.route(`**/api/sessions/*`, async (route) => {
    if (failing && route.request().method() === 'GET') {
      return route.fulfill({ status: 500, json: { error: 'boom' } });
    }
    return route.fallback();
  });

  await page.reload();
  const banner = page.locator('[role="alert"]:has-text("Failed to load this session")');
  await expect(banner).toBeVisible();
  expect(session.id.length).toBeGreaterThan(0);

  failing = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(banner).toHaveCount(0);
  await expect(page.locator('textarea')).toBeVisible();
});

test('binary preview errors are not copyable file content', async ({ page, request }) => {
  const session = await createViaApi(request, `Binary preview ${Date.now()}`);
  const config = (await (await request.get('/api/config')).json()) as { workspaceRoot: string };
  const dir = path.join(config.workspaceRoot, session.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'blob.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await page.getByText('blob.png').first().click();

  await expect(
    page.locator('[role="alert"]:has-text("Binary files cannot be previewed.")'),
  ).toBeVisible();
  await expect(page.locator('[title="Copy file"]')).toHaveCount(0);
  await expect(page.locator('[title="Download file"]')).toHaveCount(0);
});

test('login redirects home when the access gate is off', async ({ page }) => {
  await page.goto('/login');
  await page.waitForURL((url) => new URL(url).pathname === '/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
});

test.describe('mobile sessions drawer', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('escape closes the drawer', async ({ page }) => {
    await page.locator('button[title="Sessions"]').click();
    await expect(page.getByRole('button', { name: 'Close sessions' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Close sessions' })).toHaveCount(0);
  });
});
