import { expect, test, type Page, type Route } from '@playwright/test';

interface CreatedSession {
  id: string;
  title: string;
}

const createdSessionIds: string[] = [];

async function createNamedSession(
  page: Page,
  request: { post(url: string, init: { data: unknown }): Promise<{ json(): Promise<unknown> }> },
  title: string,
): Promise<CreatedSession> {
  const res = await request.post('/api/sessions', { data: { title } });
  const body = (await res.json()) as { session: CreatedSession };
  createdSessionIds.push(body.session.id);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(title);
  await expect(page.locator('[data-testid="composer-input"]')).toBeVisible();
  return body.session;
}

async function selectMode(page: Page, label: string): Promise<void> {
  await page.getByLabel(/— Permission mode/).click();
  await page.getByRole('option', { name: new RegExp(`^${label}`) }).click();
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

test('persists a mode switch across reload', async ({ page, request }) => {
  const session = await createNamedSession(page, request, 'Mode persist check');
  const patchResponse = page.waitForResponse(
    (response) =>
      response.url().includes(`/api/sessions/${session.id}`) &&
      response.request().method() === 'PATCH',
  );
  await selectMode(page, 'Plan');
  const patch = await patchResponse;
  expect(patch.status()).toBe(200);
  expect(
    ((await patch.json()) as { session: { permissionMode: string } }).session.permissionMode,
  ).toBe('plan');
  const detail = (await (await request.get(`/api/sessions/${session.id}`)).json()) as {
    session: { permissionMode: string };
  };
  expect(detail.session.permissionMode).toBe('plan');

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${session.title}")`).first().click();
  await expect(page.getByLabel(/Plan — Permission mode/)).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('header')).toContainText('plan mode');
});

test('restores the confirmed mode with a toast when the PATCH fails', async ({ page, request }) => {
  const session = await createNamedSession(page, request, 'Mode rollback check');
  const patchDone = page.waitForResponse(
    (response) =>
      response.url().includes(`/api/sessions/${session.id}`) &&
      response.request().method() === 'PATCH' &&
      response.status() === 200,
  );
  await selectMode(page, 'Plan');
  await patchDone;
  await page.route('**/api/sessions/*', async (route: Route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    await route.fulfill({ status: 500, json: { error: 'mode save failed' } });
  });
  await selectMode(page, 'Auto');
  await expect(page.getByText('mode save failed')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByLabel(/Plan — Permission mode/)).toBeVisible();
});

test('send waits for a held mode PATCH and posts the settled mode', async ({ page, request }) => {
  const session = await createNamedSession(page, request, 'Mode queue check');
  let releasePatch!: (route: Route) => Promise<void>;
  const held = new Promise<void>((resolve) => {
    releasePatch = async (route: Route) => {
      await route.fulfill({
        status: 200,
        json: {
          session: {
            permissionMode: 'plan',
            updatedAt: new Date().toISOString(),
          },
        },
      });
      resolve();
    };
  });
  let heldRoute: Route | undefined;
  let resolveHeld!: () => void;
  const heldAssigned = new Promise<void>((resolve) => {
    resolveHeld = resolve;
  });
  await page.route('**/api/sessions/*', async (route: Route) => {
    if (route.request().method() === 'PATCH' && !heldRoute) {
      heldRoute = route;
      resolveHeld();
      return;
    }
    return route.fallback();
  });
  let messagesPostBody: Record<string, unknown> | undefined;
  await page.route(`**/api/sessions/${session.id}/messages`, async (route: Route) => {
    messagesPostBody = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: [
        `data: ${JSON.stringify({ type: 'run_started', runId: 'r1', sessionId: session.id, model: 'm', permissionMode: 'plan' })}\n\n`,
        `data: ${JSON.stringify({ type: 'run_completed', status: 'completed', stats: { usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, toolCalls: 0, turns: 1, durationMs: 1, costUsd: 0 } })}\n\n`,
      ].join(''),
    });
  });

  await selectMode(page, 'Plan');
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('hello mode queue');
  await composer.press('Enter');
  await heldAssigned;
  // The run-start POST must not fire while the mode PATCH is held.
  await page.waitForTimeout(600);
  expect(messagesPostBody).toBeUndefined();
  await releasePatch(heldRoute!);
  await held;
  await expect.poll(() => messagesPostBody?.permissionMode).toBe('plan');
});

test('/mode persists through the slash command across reload', async ({ page, request }) => {
  const session = await createNamedSession(page, request, 'Mode slash check');
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('/mode plan');
  await composer.press('Enter');
  await expect(page.getByText('Permission mode: plan')).toBeVisible({ timeout: 15_000 });
  const detail = (await (await request.get(`/api/sessions/${session.id}`)).json()) as {
    session: { permissionMode: string };
  };
  expect(detail.session.permissionMode).toBe('plan');
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${session.title}")`).first().click();
  await expect(page.getByLabel(/Plan — Permission mode/)).toBeVisible({ timeout: 15_000 });
});
