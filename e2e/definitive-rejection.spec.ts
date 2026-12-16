import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test';

const RUN_STATS = {
  usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  toolCalls: 0,
  turns: 1,
  durationMs: 12,
};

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

async function selectByTitle(page: Page, title: string): Promise<void> {
  await page.locator(`button:has-text("${title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(title);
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

test('a definitively rejected send keeps its error after resync settles', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `Definitive ${Date.now()}`);
  await page.route(`**/api/sessions/${session.id}/messages`, (route: Route) =>
    route.fulfill({ status: 500, json: { error: 'boom definitive reject' } }),
  );
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectByTitle(page, session.title);

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('hello definitive');
  await composer.press('Enter');
  await expect(composer).toHaveValue('hello definitive', { timeout: 15_000 });
  // The resync terminal snapshot must not rewrite the rejection to
  // completed: the reason is still on screen well after it settles.
  const restoredAt = Date.now();
  await expect
    .poll(() => Date.now() - restoredAt, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(2000);
  await expect(page.locator('[role="alert"]:has-text("boom definitive reject")')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
});

test('a definitively rejected send does not rejoin a still-unwinding run', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const session = await createViaApi(request, `UnwindReject ${Date.now()}`);
  const now = new Date().toISOString();
  const userMessage = {
    id: 'u-unwind-reject',
    sessionId: session.id,
    role: 'user',
    content: 'running prompt',
    meta: {},
    createdAt: now,
    toolCalls: [],
  };
  const assistantMessage = {
    id: 'a-unwind-reject',
    sessionId: session.id,
    role: 'assistant',
    content: 'Working slowly…',
    meta: { usage: RUN_STATS.usage },
    createdAt: now,
    toolCalls: [],
  };
  const runningDetail = {
    ...session,
    title: session.title,
    status: 'running',
    messageCount: 2,
    todos: [],
    messages: [userMessage, assistantMessage],
  };
  const terminalDetail = {
    ...runningDetail,
    status: 'idle',
    messages: [userMessage, { ...assistantMessage, content: 'Final unwound answer' }],
  };

  // Hold only the stop handler's post-delay GET so the rejected send's
  // resync deterministically observes the still-running snapshot.
  let abortPosted = false;
  let releaseTerminal = false;
  let stopGetHeldOnce = false;
  let releaseStopGet!: () => void;
  const stopGetHeld = new Promise<void>((resolve) => {
    releaseStopGet = resolve;
  });
  let markStopGetInFlight!: () => void;
  const stopGetInFlight = new Promise<void>((resolve) => {
    markStopGetInFlight = resolve;
  });
  await page.route(`**/api/sessions/${session.id}`, async (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (abortPosted && !stopGetHeldOnce) {
      stopGetHeldOnce = true;
      markStopGetInFlight();
      await stopGetHeld;
    }
    return route.fulfill({
      status: 200,
      json: { session: releaseTerminal ? terminalDetail : runningDetail },
    });
  });
  await page.route(`**/api/sessions/${session.id}/abort`, (route: Route) => {
    abortPosted = true;
    return route.fulfill({ status: 200, json: { ok: true } });
  });
  await page.route(`**/api/sessions/${session.id}/messages`, (route: Route) =>
    route.fulfill({ status: 409, json: { error: 'still unwinding boom' } }),
  );

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectByTitle(page, session.title);
  await expect(page.getByText('Working slowly…')).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await stopGetInFlight;
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
    timeout: 15_000,
  });

  // The fresh send is definitively refused (409) while the old run is
  // still unwinding: it must restore and keep its error, not rejoin
  // the running snapshot as a pending prompt.
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('rejected prompt');
  await composer.press('Enter');
  await expect(composer).toHaveValue('rejected prompt', { timeout: 15_000 });
  await expect(page.locator('[role="alert"]:has-text("still unwinding boom")')).toBeVisible();
  const rejectedAt = Date.now();
  await expect
    .poll(() => Date.now() - rejectedAt, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(3000);
  await expect(page.locator('[role="alert"]:has-text("still unwinding boom")')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toHaveCount(0);

  // Releasing the stop fetch (ownership already lost to the rejected
  // send) and then the terminal detail converges the transcript via
  // polling while the rejection stays on screen.
  releaseStopGet();
  await expect
    .poll(() => Date.now() - rejectedAt, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(4000);
  releaseTerminal = true;
  await expect(page.getByText('Final unwound answer')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[role="alert"]:has-text("still unwinding boom")')).toBeVisible();
});

test('a pre-response transport failure keeps its error when resync proves non-persistence', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `TransportFail ${Date.now()}`);
  // No HTTP response at all: the server may or may not have accepted
  // the send, so this is ambiguous until the resync snapshot proves
  // the prompt absent (real detail: idle, no messages).
  await page.route(`**/api/sessions/${session.id}/messages`, (route) =>
    route.abort('connectionreset'),
  );
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectByTitle(page, session.title);

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('hello transport');
  await composer.press('Enter');
  await expect(composer).toHaveValue('hello transport', { timeout: 15_000 });
  // The terminal resync proved non-persistence: the draft is back and
  // the failure reason stays on screen instead of reading completed.
  const restoredAt = Date.now();
  await expect
    .poll(() => Date.now() - restoredAt, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(2000);
  await expect(page.locator('[role="alert"]').first()).toBeVisible();
  await expect(page.locator('[role="alert"]').first()).not.toBeEmpty();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
});
