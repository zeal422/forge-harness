import { test, expect, type Page, type Route } from '@playwright/test';

/**
 * Character-history budget behavior at the user boundary. The automatic
 * case seeds a real persisted session whose kept tail cannot fit, so the
 * run rejects before any provider request. Manual cases intercept the
 * compact response with fixed payloads and assert the toast plus the
 * resync and workspace refresh requests.
 */

async function importSession(
  request: {
    post: (
      url: string,
      init: { data: unknown },
    ) => Promise<{ ok(): boolean; json(): Promise<unknown> }>;
  },
  title: string,
  contents: string[],
): Promise<string> {
  const imported = await request.post('/api/sessions/import', {
    data: {
      format: 'forge-session',
      version: 1,
      session: { title, model: 'llama3.1', providerId: 'ollama' },
      messages: contents.map((content) => ({ role: 'user', content })),
      todos: [],
    },
  });
  expect(imported.ok()).toBeTruthy();
  const body = (await imported.json()) as { session: { id: string } };
  return body.session.id;
}

async function openSession(page: Page, title: string): Promise<void> {
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(title);
  await expect(page.locator('[data-testid="composer-input"]')).toBeVisible();
}

test.describe('context budget', () => {
  test('rejects an over-budget automatic run before any assistant reply', async ({
    page,
    request,
  }) => {
    const contents = Array.from(
      { length: 14 },
      (_, index) => `seed-${index} ${'x'.repeat(20_000)}`,
    );
    const sessionId = await importSession(request, 'Budget overflow checks', contents);
    await openSession(page, 'Budget overflow checks');

    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('continue');
    await composer.press('Enter');

    // The actionable rejection survives stream settlement in the banner.
    const alert = page.locator('[role="alert"]:has-text("160000-character budget")');
    await expect(alert).toContainText('160000-character budget', { timeout: 15_000 });
    await expect(alert).toContainText('preflight-over-budget');
    await expect(alert).toContainText('Start a new session to continue');

    // No assistant reply was produced for the rejected turn: every persisted
    // assistant row is content-empty, and the last one carries the error.
    const detailResponse = await request.get(`/api/sessions/${sessionId}`);
    expect(detailResponse.ok()).toBeTruthy();
    const detail = (await detailResponse.json()) as {
      session: {
        messages: Array<{ role: string; content: string; meta: { error?: string } }>;
      };
    };
    const assistants = detail.session.messages.filter((message) => message.role === 'assistant');
    expect(assistants.every((message) => message.content.trim() === '')).toBe(true);
    expect(assistants.at(-1)?.meta.error).toContain('preflight-over-budget');

    // The persisted error still renders after a reload.
    await page.reload();
    await openSession(page, 'Budget overflow checks');
    await expect(page.getByText(/preflight-over-budget/).first()).toBeVisible({
      timeout: 15_000,
    });
  });

  test('warns on over-budget manual compaction and resyncs refreshed state', async ({
    page,
    request,
  }) => {
    await importSession(request, 'Manual budget warning', ['hello there']);
    const sessionDetailGets: string[] = [];
    const workspaceGets: string[] = [];
    let counting = false;
    page.on('request', (req) => {
      if (!counting) return;
      const url = req.url();
      if (req.method() === 'GET' && /\/api\/sessions\/[^/]+$/.test(url)) {
        sessionDetailGets.push(url);
      }
      if (req.method() === 'GET' && url.includes('/api/workspace?')) {
        workspaceGets.push(url);
      }
    });
    await openSession(page, 'Manual budget warning');

    await page.route('**/api/sessions/*/compact', (route: Route) =>
      route.fulfill({
        status: 200,
        json: {
          ok: true,
          reason: 'compacted',
          droppedMessages: 3,
          droppedToolCalls: 1,
          charsBefore: 300_000,
          charsAfter: 220_008,
          overBudget: true,
          maxChars: 160_000,
          summary: 'summary',
          summarySource: 'model',
        },
      }),
    );

    counting = true;
    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('/compact');
    await composer.press('Enter');

    await expect(
      page.getByText(
        'Compacted, but history is still over the 160000-character budget (220008 chars in history).',
      ),
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/context freed/)).toHaveCount(0);
    await expect.poll(() => sessionDetailGets.length, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect.poll(() => workspaceGets.length, { timeout: 15_000 }).toBeGreaterThan(0);
  });

  test('warns on a transaction running refusal without resyncing', async ({ page, request }) => {
    await importSession(request, 'Manual refusal warning', ['hello there']);
    const sessionDetailGets: string[] = [];
    const workspaceGets: string[] = [];
    let counting = false;
    page.on('request', (req) => {
      if (!counting) return;
      const url = req.url();
      if (req.method() === 'GET' && /\/api\/sessions\/[^/]+$/.test(url)) {
        sessionDetailGets.push(url);
      }
      if (req.method() === 'GET' && url.includes('/api/workspace?')) {
        workspaceGets.push(url);
      }
    });
    await openSession(page, 'Manual refusal warning');

    await page.route('**/api/sessions/*/compact', (route: Route) =>
      route.fulfill({
        status: 200,
        json: {
          ok: false,
          reason: 'running',
          droppedMessages: 0,
          droppedToolCalls: 0,
          charsBefore: 200_000,
          charsAfter: 220_008,
          overBudget: true,
          maxChars: 160_000,
          summary: null,
          summarySource: null,
        },
      }),
    );

    counting = true;
    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('/compact');
    await composer.press('Enter');

    await expect(
      page.getByText(
        'A run claimed this session while summarizing; nothing was compacted. History remains over the 160000-character budget (220008 chars in history).',
      ),
    ).toBeVisible({ timeout: 15_000 });
    // Give any stray resync or refresh a chance to fire, then prove neither did.
    await page.waitForTimeout(750);
    expect(sessionDetailGets).toHaveLength(0);
    expect(workspaceGets).toHaveLength(0);
  });

  test('shows the compact route error without a budget warning', async ({ page, request }) => {
    await importSession(request, 'Manual error refusal', ['hello there']);
    await openSession(page, 'Manual error refusal');

    // Match the real route: credential failures answer 500 with an error
    // body, which the client surfaces through its fetch rejection path.
    await page.route('**/api/sessions/*/compact', (route: Route) =>
      route.fulfill({
        status: 500,
        json: { error: 'factory down' },
      }),
    );

    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('/compact');
    await composer.press('Enter');

    await expect(page.getByText('factory down')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Nothing to compact.')).toHaveCount(0);
    await expect(page.getByText('chars in history')).toHaveCount(0);
  });
});
