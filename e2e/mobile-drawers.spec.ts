import { expect, test, type APIRequestContext } from '@playwright/test';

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

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
});

test.afterAll(async ({ request }) => {
  for (const id of createdSessionIds) {
    await request.delete(`/api/sessions/${id}`).catch(() => undefined);
  }
});

test.describe('mobile sessions drawer', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('escape closes the drawer and focus returns to the opener', async ({ page }) => {
    await page.locator('button[title="Sessions"]').click();
    await expect(page.getByRole('button', { name: 'Close drawer' })).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.closest('div.fixed') !== null))
      .toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Close sessions' })).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('title') === 'Sessions'))
      .toBe(true);
  });

  test('declining a dirty discard keeps the sessions drawer open', async ({ page, request }) => {
    const stamp = Date.now();
    const a = await createViaApi(request, `Drawerdec A ${stamp}`);
    const b = await createViaApi(request, `Drawerdec B ${stamp}`);
    await page.reload();
    await expect(page.getByText('FORGE').first()).toBeVisible();
    const openSessions = async () => {
      await page.locator('button[title="Sessions"]').click();
      await expect(page.locator('div.fixed.inset-0')).toBeVisible();
    };
    const pickFromDrawer = async (title: string) => {
      await page
        .locator('div.fixed.inset-0')
        .locator(`button:has-text("${title}")`)
        .first()
        .click();
    };

    await openSessions();
    await pickFromDrawer(a.title);
    await expect(page.locator('header p').first()).toHaveText(a.title);
    await page.locator('button[title="Workspace and run details"]').click();
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    const prompt = page
      .locator('div.fixed.inset-0')
      .locator('label:has-text("System prompt override") textarea');
    await expect(prompt).toBeVisible();
    await prompt.fill('dirty mobile edits');
    await page.keyboard.press('Escape');
    await expect(page.locator('div.fixed.inset-0')).toHaveCount(0);

    await openSessions();
    page.once('dialog', (dialog) => void dialog.dismiss());
    await pickFromDrawer(b.title);
    await expect(page.locator('div.fixed.inset-0')).toBeVisible();
    await expect(page.locator('header p').first()).toHaveText(a.title);

    page.once('dialog', (dialog) => void dialog.accept());
    await pickFromDrawer(b.title);
    await expect(page.locator('header p').first()).toHaveText(b.title);
    await expect(page.locator('div.fixed.inset-0')).toHaveCount(0);
  });

  test('running composer actions stay inside a narrow viewport', async ({ page, request }) => {
    test.setTimeout(90_000);
    const session = await createViaApi(request, `Narrow run ${Date.now()}`);
    // Hold the POST response: the optimistic running state already shows
    // Steer/Stop while the request is pending.
    let releasePost!: () => void;
    const postHeld = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    let markPostInFlight!: () => void;
    const postInFlight = new Promise<void>((resolve) => {
      markPostInFlight = resolve;
    });
    let held = false;
    await page.route(`**/api/sessions/${session.id}/messages`, async (route) => {
      if (!held) {
        held = true;
        markPostInFlight();
        await postHeld;
      }
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: 'data: {"type":"run_completed","status":"completed","stats":{"usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15},"toolCalls":0,"turns":1,"durationMs":12}}\n\n',
      });
    });

    await page.reload();
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await page.locator('button[title="Sessions"]').click();
    await page
      .locator('div.fixed.inset-0')
      .locator(`button:has-text("${session.title}")`)
      .first()
      .click();
    await page.keyboard.press('Escape');
    await expect(page.locator('header p').first()).toHaveText(session.title);

    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('narrow hello');
    await composer.press('Enter');
    await postInFlight;

    const stop = page.getByRole('button', { name: 'Stop' });
    await expect(stop).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(
        () =>
          page
            .getByTestId('composer-row')
            .evaluate((element) => window.getComputedStyle(element).flexWrap),
        { timeout: 15_000 },
      )
      .toBe('wrap');
    const stopRight = await stop.evaluate((element) => element.getBoundingClientRect().right);
    expect(stopRight).toBeLessThanOrEqual(391);
    const steerLeft = await page
      .getByRole('button', { name: 'Steer', exact: true })
      .evaluate((element) => element.getBoundingClientRect().left);
    expect(steerLeft).toBeGreaterThanOrEqual(0);
    releasePost();
    await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  });

  test('drawer focus survives rerenders during a run', async ({ page, request }) => {
    test.setTimeout(90_000);
    const session = await createViaApi(request, `Drawer focus ${Date.now()}`);
    let releasePost!: () => void;
    const postHeld = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    let markPostInFlight!: () => void;
    const postInFlight = new Promise<void>((resolve) => {
      markPostInFlight = resolve;
    });
    let held = false;
    await page.route(`**/api/sessions/${session.id}/messages`, async (route) => {
      if (!held) {
        held = true;
        markPostInFlight();
        await postHeld;
      }
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: 'data: {"type":"run_completed","status":"completed","stats":{"usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15},"toolCalls":0,"turns":1,"durationMs":12}}\n\n',
      });
    });

    await page.reload();
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await page.locator('button[title="Sessions"]').click();
    await page
      .locator('div.fixed.inset-0')
      .locator(`button:has-text("${session.title}")`)
      .first()
      .click();
    await page.keyboard.press('Escape');
    await expect(page.locator('header p').first()).toHaveText(session.title);

    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('running drawer focus');
    await composer.press('Enter');
    await postInFlight;

    await page.locator('button[title="Sessions"]').click();
    const search = page.locator('div.fixed.inset-0').getByLabel('Search sessions');
    await search.focus();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
      .toBe('Search sessions');
    // The run poll tick rerenders AppShell; focus must stay in the drawer.
    await page.waitForTimeout(3_500);
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe(
      'Search sessions',
    );
    // Shift+Tab from the first drawer control wraps inside the dialog
    // instead of escaping to the backdrop or page behind it.
    await page.getByRole('button', { name: 'Close drawer' }).focus();
    await page.keyboard.press('Shift+Tab');
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null))
      .toBe(true);
    releasePost();
  });
});

test.describe('mobile right drawer trap', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('tab wrapping skips hidden retained run panel controls', async ({ page, request }) => {
    const session = await createViaApi(request, `Right trap ${Date.now()}`);
    await page.reload();
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await page.locator('button[title="Sessions"]').click();
    await page
      .locator('div.fixed.inset-0')
      .locator(`button:has-text("${session.title}")`)
      .first()
      .click();
    await page.keyboard.press('Escape');
    await expect(page.locator('header p').first()).toHaveText(session.title);

    await page.locator('button[title="Workspace and run details"]').click();
    const dialog = page.locator('div.fixed.inset-0').locator('[role="dialog"]');
    await expect(dialog).toBeVisible();
    const closePanel = page.getByRole('button', { name: 'Close panel', exact: true }).first();
    await closePanel.focus();
    await page.keyboard.press('Shift+Tab');
    // Wrapping lands on the last VISIBLE control, not a hidden RunPanel
    // textarea kept mounted behind the Files tab.
    const state = await page.evaluate(() => ({
      tag: document.activeElement?.tagName ?? '',
      rects: document.activeElement?.getClientRects().length ?? 0,
      inDialog: document.activeElement?.closest('[role="dialog"]') !== null,
      isClose: document.activeElement?.getAttribute('aria-label') === 'Close panel',
    }));
    expect(state.inDialog).toBe(true);
    expect(state.rects).toBeGreaterThan(0);
    expect(state.isClose).toBe(false);
  });

  test('the right drawer mounts one workspace panel, not two', async ({ page, request }) => {
    const session = await createViaApi(request, `One panel ${Date.now()}`);
    await page.reload();
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await page.locator('button[title="Sessions"]').click();
    await page
      .locator('div.fixed.inset-0')
      .locator(`button:has-text("${session.title}")`)
      .first()
      .click();
    await page.keyboard.press('Escape');
    await expect(page.locator('header p').first()).toHaveText(session.title);

    await page.locator('button[title="Workspace and run details"]').click();
    await expect(page.locator('div.fixed.inset-0').locator('[role="dialog"]')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Refresh', exact: true }).first()).toBeVisible();
    // Give a hypothetical second instance time to finish its own fetch and
    // render, then require exactly one tree. (Request counts are not
    // asserted: dev StrictMode double-invokes mount effects.)
    await page.waitForTimeout(1_500);
    // DOM count, not role-based: a duplicate aside copy would be
    // display:none at this width and invisible to the accessibility tree.
    await expect(page.locator('button[aria-label="Refresh"]')).toHaveCount(1);
    // The backdrop dismisses on pointer interaction even though it is not
    // a focusable or exposed control.
    await page
      .locator('div.fixed.inset-0 div[aria-hidden="true"]')
      .click({ position: { x: 10, y: 10 } });
    await expect(page.locator('div.fixed.inset-0 [role="dialog"]')).toHaveCount(0);
  });

  test('run panel edits survive closing and reopening the right drawer', async ({
    page,
    request,
  }) => {
    const session = await createViaApi(request, `Drawer edits ${Date.now()}`);
    await page.reload();
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await page.locator('button[title="Sessions"]').click();
    await page
      .locator('div.fixed.inset-0')
      .locator(`button:has-text("${session.title}")`)
      .first()
      .click();
    await page.keyboard.press('Escape');
    await expect(page.locator('header p').first()).toHaveText(session.title);

    await page.locator('button[title="Workspace and run details"]').click();
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    const prompt = page
      .locator('div.fixed.inset-0')
      .locator('label:has-text("System prompt override") textarea');
    await prompt.fill('unsaved drawer edit');

    await page.keyboard.press('Escape');
    await page.locator('button[title="Workspace and run details"]').click();
    await expect(prompt).toHaveValue('unsaved drawer edit');
  });

  test('escape closes an open run panel dropdown before the right drawer', async ({
    page,
    request,
  }) => {
    const session = await createViaApi(request, `Right escape ${Date.now()}`);
    await page.reload();
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await page.locator('button[title="Sessions"]').click();
    await page
      .locator('div.fixed.inset-0')
      .locator(`button:has-text("${session.title}")`)
      .first()
      .click();
    await page.keyboard.press('Escape');
    await expect(page.locator('header p').first()).toHaveText(session.title);

    const opener = page.locator('button[title="Workspace and run details"]');
    await opener.click();
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    const dialog = page.locator('div.fixed.inset-0').locator('[role="dialog"]');
    const providerTrigger = dialog.locator('label:has-text("Provider") button').first();
    await providerTrigger.click();
    await expect(page.getByRole('listbox')).toBeVisible();

    // The first Escape belongs to the topmost layer: only the listbox closes,
    // and focus returns to the dropdown trigger inside the still-open drawer.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('listbox')).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(providerTrigger).toBeFocused();

    // With no listbox open, the next Escape closes the drawer itself and
    // focus returns to the button that opened it.
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  });
});
