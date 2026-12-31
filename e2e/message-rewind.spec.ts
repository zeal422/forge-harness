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

test('rewind menu clamps inside the chat column and supports keyboard focus', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `Rewind geo ${Date.now()}`);
  const real = (await (await request.get(`/api/sessions/${session.id}`)).json()).session as Record<
    string,
    unknown
  >;
  const targetMessage = {
    id: 'user-geo-1',
    sessionId: session.id,
    role: 'user',
    content: 'rewind target message',
    meta: {},
    createdAt: new Date().toISOString(),
    toolCalls: [],
  };
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        json: { session: { ...real, status: 'idle', messages: [targetMessage] } },
      });
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await page.getByText('rewind target message').hover();
  const trigger = page.locator(
    '[title="Rewind options for this message (this message stays; Conversation only and Code + conversation drop later messages)"]',
  );
  await trigger.evaluate((element) => element.focus());
  await page.keyboard.press('ArrowDown');
  const menu = page.locator('[role="menu"]');
  await expect(menu).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('role') === 'menuitem'))
    .toBe(true);

  const geometry = await page.evaluate(() => {
    const menuElement = document.querySelector('[role="menu"]');
    const menuRect = menuElement?.getBoundingClientRect();
    let ancestor = menuElement?.parentElement ?? null;
    while (ancestor) {
      const style = window.getComputedStyle(ancestor);
      const rect = ancestor.getBoundingClientRect();
      if (
        (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
        rect.width < window.innerWidth
      ) {
        return { menuRight: menuRect?.right ?? 0, boundary: rect.right };
      }
      ancestor = ancestor.parentElement;
    }
    return { menuRight: menuRect?.right ?? 0, boundary: window.innerWidth };
  });
  expect(geometry.menuRight).toBeLessThanOrEqual(geometry.boundary + 1);

  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.activeElement?.getAttribute('title') ===
          'Rewind options for this message (this message stays; Conversation only and Code + conversation drop later messages)',
      ),
    )
    .toBe(true);

  // Enter on the focused trigger opens the menu with focus on the first
  // item, like ArrowDown does.
  await trigger.evaluate((element) => (element as HTMLElement).focus());
  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('role') === 'menuitem'))
    .toBe(true);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  // ArrowDown on the trigger while the menu is already open (opened by
  // click) moves focus to the first item instead of doing nothing.
  await trigger.evaluate((element) => (element as HTMLElement).click());
  await page.keyboard.press('ArrowDown');
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('role') === 'menuitem'))
    .toBe(true);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  // Normal completion with the trigger still mounted (the response keeps
  // the messages) returns focus to the trigger itself.
  await page.route(`**/api/sessions/${session.id}/rewind`, (route) =>
    route.fulfill({
      status: 200,
      json: {
        ok: true,
        restoredFiles: 0,
        removedFiles: 0,
        removedMessages: 0,
        skippedPaths: [],
        session: { ...real, status: 'idle', messages: [targetMessage] },
      },
    }),
  );
  const normalRewindResponse = page.waitForResponse(
    (response) =>
      response.url().includes(`/api/sessions/${session.id}/rewind`) &&
      response.request().method() === 'POST',
  );
  await trigger.evaluate((element) => (element as HTMLElement).click());
  await page.getByRole('menuitem', { name: 'Conversation only' }).click();
  await normalRewindResponse;
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('title')), {
      timeout: 15_000,
    })
    .toBe(
      'Rewind options for this message (this message stays; Conversation only and Code + conversation drop later messages)',
    );

  // Selecting a conversation rewind unmounts the trigger once the delayed
  // response lands; focus must end on the chat scroll region, not body.
  await page.route(`**/api/sessions/${session.id}/rewind`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return route.fulfill({
      status: 200,
      json: {
        ok: true,
        restoredFiles: 0,
        removedFiles: 0,
        removedMessages: 1,
        skippedPaths: [],
        session: { ...real, messages: [] },
      },
    });
  });
  const rewindResponse = page.waitForResponse(
    (response) =>
      response.url().includes(`/api/sessions/${session.id}/rewind`) &&
      response.request().method() === 'POST',
  );
  await trigger.evaluate((element) => (element as HTMLElement).click());
  await page.getByRole('menuitem', { name: 'Conversation only' }).click();
  // Moving focus during the in-flight rewind must win over the completion
  // refocus: the composer keeps focus instead of being pulled back.
  await page.locator('[data-testid="composer-input"]').focus();
  // Barrier: the rewind response landed and its trigger unmounted before
  // retained-focus assertions below.
  await rewindResponse;
  await expect(trigger).toHaveCount(0, { timeout: 15_000 });
  await expect
    .poll(
      () =>
        page.evaluate(
          () => document.activeElement?.getAttribute('data-testid') === 'composer-input',
        ),
      { timeout: 15_000 },
    )
    .toBe(true);
});

test('Escape closes the rewind menu before the open context popover', async ({ page, request }) => {
  const session = await createViaApi(request, `Rewind escape ${Date.now()}`);
  const real = (await (await request.get(`/api/sessions/${session.id}`)).json()).session as Record<
    string,
    unknown
  >;
  const targetMessage = {
    id: 'user-escape-1',
    sessionId: session.id,
    role: 'user',
    content: 'escape target message',
    meta: {},
    createdAt: new Date().toISOString(),
    toolCalls: [],
  };
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        json: { session: { ...real, status: 'idle', messages: [targetMessage] } },
      });
    }
    return route.fallback();
  });
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await page.getByText('escape target message').hover();

  const popover = page.getByRole('dialog', { name: 'Context window' });
  await page.getByRole('button', { name: /Context \d+% used/ }).click();
  await expect(popover).toBeVisible();

  const trigger = page.locator(
    '[title="Rewind options for this message (this message stays; Conversation only and Code + conversation drop later messages)"]',
  );
  await trigger.evaluate((element) => element.focus());
  await page.keyboard.press('ArrowDown');
  const menu = page.locator('[role="menu"]');
  await expect(menu).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('role') === 'menuitem'))
    .toBe(true);

  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(popover).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
});

test('short user message bubble is compact and the rewind trigger sits outside it', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const session = await createViaApi(request, `Rewind bubble ${Date.now()}`);
  const real = (await (await request.get(`/api/sessions/${session.id}`)).json()).session as Record<
    string,
    unknown
  >;
  const targetMessage = {
    id: 'user-bubble-1',
    sessionId: session.id,
    role: 'user',
    content: 'hey',
    meta: {},
    createdAt: new Date().toISOString(),
    toolCalls: [],
  };
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        json: { session: { ...real, status: 'idle', messages: [targetMessage] } },
      });
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);

  const bubble = page.locator('[data-testid="user-message-bubble"]');
  await expect(bubble).toBeVisible();
  const box = await bubble.boundingBox();
  expect(box).not.toBeNull();
  // One short line plus padding: the hidden rewind row must not inflate it.
  expect(box!.height).toBeLessThan(60);
  const triggerOutside = await page.evaluate(() => {
    const bubbleEl = document.querySelector('[data-testid="user-message-bubble"]');
    const triggerEl = document.querySelector(
      '[title="Rewind options for this message (this message stays; Conversation only and Code + conversation drop later messages)"]',
    );
    return bubbleEl !== null && triggerEl !== null && !bubbleEl.contains(triggerEl);
  });
  expect(triggerOutside).toBe(true);
});
