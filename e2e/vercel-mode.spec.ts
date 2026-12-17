import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

/** Sessions this suite created on the server, deleted again in afterAll. */
const createdSessionIds: string[] = [];

async function createSessionViaUi(page: Page): Promise<string> {
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await page.locator('button:has-text("New session")').first().click();
  const body = (await (await createdResponse).json()) as { session?: { id: string } };
  expect(body.session, `session creation failed: ${JSON.stringify(body)}`).toBeDefined();
  createdSessionIds.push(body.session!.id);
  return body.session!.id;
}

async function mockConfig(
  page: Page,
  request: APIRequestContext,
  messageBodyLimitBytes: number,
): Promise<void> {
  const real = (await (await request.get('/api/config')).json()) as Record<string, unknown>;
  await page.route('**/api/config', (route) =>
    route.fulfill({
      status: 200,
      json: { ...real, messageBodyLimitBytes, importBodyLimitBytes: messageBodyLimitBytes },
    }),
  );
}

function maxImage(name: string): { name: string; mimeType: string; buffer: Buffer } {
  return { name, mimeType: 'image/png', buffer: Buffer.alloc(2_500_000, 1) };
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

test('refuses a second maximum-size image under the hosted body limit', async ({
  page,
  request,
}) => {
  await mockConfig(page, request, 4_000_000);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await createSessionViaUi(page);
  await page.locator('input[type="file"]').setInputFiles([maxImage('a.png'), maxImage('b.png')]);
  await expect(page.getByText(/remains/)).toBeVisible();
  await expect(page.locator('img[alt="a.png"]')).toHaveCount(1);
  await expect(page.locator('img[alt="b.png"]')).toHaveCount(0);
});

const MOCK_SESSION_ID = 'mock-session-auto';

async function mockAutoCreation(
  page: Page,
  request: APIRequestContext,
): Promise<{ body?: Record<string, unknown>; creations: number }> {
  const captured: { body?: Record<string, unknown>; creations: number } = { creations: 0 };
  const config = (await (await request.get('/api/config')).json()) as {
    defaultModel: string;
    defaultProvider: string;
  };
  const detail = {
    id: MOCK_SESSION_ID,
    title: 'New session',
    status: 'idle',
    model: config.defaultModel,
    providerId: config.defaultProvider,
    permissionMode: 'auto',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messageCount: 0,
    stats: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      toolCalls: 0,
      turns: 0,
      durationMs: 0,
      costUsd: 0,
    },
    systemPrompt: null,
    todos: [],
    messages: [],
  };
  await page.route('**/api/sessions', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ status: 200, json: { sessions: [] } });
    }
    captured.creations += 1;
    return route.fulfill({ status: 201, json: { session: detail } });
  });
  await page.route(`**/api/sessions/${MOCK_SESSION_ID}/messages`, (route) => {
    captured.body = route.request().postDataJSON() as Record<string, unknown>;
    const events = [
      {
        type: 'run_started',
        runId: 'run-1',
        sessionId: MOCK_SESSION_ID,
        model: config.defaultModel,
        permissionMode: 'auto',
      },
      { type: 'turn_started', turn: 1, maxTurns: 40 },
      { type: 'assistant_start', messageId: 'message-1', turn: 1 },
      { type: 'text_delta', messageId: 'message-1', delta: 'mock reply' },
      {
        type: 'assistant_end',
        messageId: 'message-1',
        turn: 1,
        content: 'mock reply',
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      },
      {
        type: 'run_completed',
        status: 'completed',
        stats: {
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          toolCalls: 0,
          turns: 1,
          durationMs: 12,
        },
      },
    ];
    return route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    });
  });
  return captured;
}

test('create-then-send carries the adopted auto mode on a fresh deployment', async ({
  page,
  request,
}) => {
  const captured = await mockAutoCreation(page, request);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator('[data-testid=\"composer-input\"]').fill('hello auto');
  await page.locator('[data-testid=\"composer-input\"]').press('Enter');
  await expect(page.getByText('mock reply')).toBeVisible({ timeout: 15_000 });
  expect(captured.body?.permissionMode).toBe('auto');
  await expect(page.getByText('Auto', { exact: true }).first()).toBeVisible();
});

test('new-session then send carries the adopted auto mode', async ({ page, request }) => {
  const captured = await mockAutoCreation(page, request);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await page.locator('button:has-text("New session")').first().click();
  await createdResponse;
  await expect(page.getByText('Auto', { exact: true }).first()).toBeVisible();
  expect(captured.creations).toBe(1);
  await page.locator('[data-testid=\"composer-input\"]').fill('hello after new');
  await page.locator('[data-testid=\"composer-input\"]').press('Enter');
  await expect(page.getByText('mock reply')).toBeVisible({ timeout: 15_000 });
  expect(captured.body?.permissionMode).toBe('auto');
  expect(captured.creations).toBe(1);
  await expect(page.getByText('Auto', { exact: true }).first()).toBeVisible();
});

test('enforces the cumulative byte budget at the local limit too', async ({ page, request }) => {
  await mockConfig(page, request, 12_000_000);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await createSessionViaUi(page);
  await page
    .locator('input[type="file"]')
    .setInputFiles([maxImage('a.png'), maxImage('b.png'), maxImage('c.png'), maxImage('d.png')]);
  await expect(page.getByText(/remains/)).toBeVisible();
  await expect(page.locator('img[alt="a.png"]')).toHaveCount(1);
  await expect(page.locator('img[alt="b.png"]')).toHaveCount(1);
  await expect(page.locator('img[alt="c.png"]')).toHaveCount(1);
  await expect(page.locator('img[alt="d.png"]')).toHaveCount(0);
});

test('keeps the legacy per-image rules at the local limit', async ({ page, request }) => {
  await mockConfig(page, request, 12_000_000);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await createSessionViaUi(page);
  await page.locator('input[type="file"]').setInputFiles([maxImage('a.png'), maxImage('b.png')]);
  await expect(page.locator('img[alt="a.png"]')).toBeVisible();
  await expect(page.locator('img[alt="b.png"]')).toBeVisible();
});
