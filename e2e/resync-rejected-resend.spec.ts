import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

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

test('a definitively rejected send leaves no optimistic copy for the resubmission', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `Rejected resend ${Date.now()}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);

  let failing = true;
  const now = new Date().toISOString();
  await page.route(`**/api/sessions/${session.id}/messages`, (route) => {
    if (failing) {
      return route.fulfill({ status: 500, json: { error: 'Rejected for test.' } });
    }
    return route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: '',
    });
  });
  await page.route(`**/api/sessions/${session.id}`, (route) => {
    if (failing) {
      return route.fulfill({ status: 500, json: { error: 'detail down' } });
    }
    return route.fulfill({
      status: 200,
      json: {
        session: {
          ...session,
          title: session.title,
          status: 'idle',
          messageCount: 1,
          messages: [
            {
              id: 'srv-user-1',
              sessionId: session.id,
              role: 'user',
              content: 'retry me',
              meta: {},
              createdAt: now,
              toolCalls: [],
            },
          ],
        },
        pending: { approvals: [], questions: [] },
      },
    });
  });

  const composer = page.locator('[data-testid="composer-input"]');
  const chatScroll = page.locator('[data-chat-scroll]');
  await composer.fill('retry me');
  await composer.press('Enter');

  await expect(page.locator('[role="alert"]:has-text("Rejected for test.")')).toBeVisible();
  await expect(composer).toHaveValue('retry me');
  // The failed optimistic bubble must be gone even though resync failed:
  // a leftover local copy would reserve the resubmission settled row.
  await expect(chatScroll).not.toContainText('retry me');

  failing = false;
  await composer.press('Enter');
  await expect(composer).toHaveValue('', { timeout: 15_000 });
  const chatText = await chatScroll.innerText();
  expect(chatText.split('retry me').length - 1).toBe(1);
});
