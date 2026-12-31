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

const RUN_COMPLETED_BODY =
  'data: {"type":"run_completed","status":"completed","stats":{"usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15},"toolCalls":0,"turns":1,"durationMs":12}}\n\n';

test('image-only enter during a run keeps attachments instead of posting an empty steer', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const a = await createViaApi(request, `Imgenter ${Date.now()}`);
  let calls = 0;
  let releasePost1!: () => void;
  const post1Held = new Promise<void>((resolve) => {
    releasePost1 = resolve;
  });
  let markPost1InFlight!: () => void;
  const post1InFlight = new Promise<void>((resolve) => {
    markPost1InFlight = resolve;
  });
  await page.route(`**/api/sessions/${a.id}/messages`, async (route) => {
    calls += 1;
    if (calls === 1) {
      markPost1InFlight();
      await post1Held;
    }
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: RUN_COMPLETED_BODY,
    });
  });
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('main prompt');
  await composer.press('Enter');
  await post1InFlight;
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await page.locator('input[type="file"]').setInputFiles({
    name: 'keep-me.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]),
  });
  await expect(page.locator('img[alt="keep-me.png"]')).toBeVisible();
  await composer.press('Enter');
  await expect(
    page.getByText('Add text to steer the run; images stay attached for your next message.'),
  ).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => calls, { intervals: [100, 200, 400] }).toBe(1);
  await expect(page.locator('img[alt="keep-me.png"]')).toBeVisible();
  await expect(page.getByText('Message content is required')).toHaveCount(0);
  releasePost1();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
    timeout: 15_000,
  });
});
test('re-clicking the active session during a run does not clobber streaming state', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const a = await createViaApi(request, `Reclick ${Date.now()}`);
  let detailRequests = 0;
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (req.method() === 'GET' && url.pathname === `/api/sessions/${a.id}`) {
      detailRequests += 1;
    }
  });
  let releasePost!: () => void;
  const postHeld = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  let markPostInFlight!: () => void;
  const postInFlight = new Promise<void>((resolve) => {
    markPostInFlight = resolve;
  });
  let held = false;
  await page.route(`**/api/sessions/${a.id}/messages`, async (route) => {
    if (!held) {
      held = true;
      markPostInFlight();
      await postHeld;
    }
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: RUN_COMPLETED_BODY,
    });
  });
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('main prompt');
  await composer.press('Enter');
  await postInFlight;
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  const detailRequestsBefore = detailRequests;
  await selectSessionByTitle(page, a.title);
  await expect(page.getByText('A run is in progress in this session.')).toBeVisible({
    timeout: 15_000,
  });
  expect(detailRequests).toBe(detailRequestsBefore);
  await expect(page.getByText('main prompt')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible();
  releasePost();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
    timeout: 15_000,
  });
});
test('a delayed stop snapshot cannot overwrite a newer run on the same session', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const a = await createViaApi(request, `Stopgen ${Date.now()}`);
  let calls = 0;
  let releasePost1!: () => void;
  const post1Held = new Promise<void>((resolve) => {
    releasePost1 = resolve;
  });
  let markPost1InFlight!: () => void;
  const post1InFlight = new Promise<void>((resolve) => {
    markPost1InFlight = resolve;
  });
  let releasePost2!: () => void;
  const post2Held = new Promise<void>((resolve) => {
    releasePost2 = resolve;
  });
  let markPost2InFlight!: () => void;
  const post2InFlight = new Promise<void>((resolve) => {
    markPost2InFlight = resolve;
  });
  await page.route(`**/api/sessions/${a.id}/messages`, async (route) => {
    calls += 1;
    if (calls === 1) {
      markPost1InFlight();
      await post1Held;
    } else {
      markPost2InFlight();
      await post2Held;
    }
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: RUN_COMPLETED_BODY,
    });
  });
  // The real abort route 409s on an idle (mocked) run; stub it to the
  // success shape stop() expects, and hold the post-stop detail fetch.
  await page.route(`**/api/sessions/${a.id}/abort`, (route) =>
    route.fulfill({ status: 200, json: { ok: true } }),
  );
  let armStopDetail = false;
  let releaseStopDetail!: () => void;
  const stopDetailHeld = new Promise<void>((resolve) => {
    releaseStopDetail = resolve;
  });
  let markStopDetailInFlight!: () => void;
  const stopDetailInFlight = new Promise<void>((resolve) => {
    markStopDetailInFlight = resolve;
  });
  let stopDetailHeldOnce = false;
  await page.route(`**/api/sessions/${a.id}`, async (route) => {
    if (route.request().method() === 'GET' && armStopDetail && !stopDetailHeldOnce) {
      stopDetailHeldOnce = true;
      markStopDetailInFlight();
      await stopDetailHeld;
    }
    return route.fallback();
  });
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('first prompt');
  await composer.press('Enter');
  await post1InFlight;
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  armStopDetail = true;
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await stopDetailInFlight;
  await composer.fill('second prompt');
  await composer.press('Enter');
  await post2InFlight;
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  releaseStopDetail();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(page.locator('p:text-is("second prompt")')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible();
  releasePost1();
  releasePost2();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
    timeout: 15_000,
  });
});
test('a steering text failed after switching away is preserved in its own session draft', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const a = await createViaApi(request, `Foreignsteer A ${stamp}`);
  const b = await createViaApi(request, `Foreignsteer B ${stamp}`);
  let calls = 0;
  let releasePost1!: () => void;
  const post1Held = new Promise<void>((resolve) => {
    releasePost1 = resolve;
  });
  let markPost1InFlight!: () => void;
  const post1InFlight = new Promise<void>((resolve) => {
    markPost1InFlight = resolve;
  });
  let releasePost2!: () => void;
  const post2Held = new Promise<void>((resolve) => {
    releasePost2 = resolve;
  });
  let markPost2InFlight!: () => void;
  const post2InFlight = new Promise<void>((resolve) => {
    markPost2InFlight = resolve;
  });
  await page.route(`**/api/sessions/${a.id}/messages`, async (route) => {
    calls += 1;
    if (calls === 1) {
      markPost1InFlight();
      await post1Held;
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: RUN_COMPLETED_BODY,
      });
    }
    markPost2InFlight();
    await post2Held;
    return route.fulfill({ status: 500, json: { error: 'steer boom' } });
  });
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('main prompt');
  await composer.press('Enter');
  await post1InFlight;
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await composer.fill('steer text');
  await page.getByRole('button', { name: 'Steer', exact: true }).click();
  await post2InFlight;
  releasePost1();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
    timeout: 15_000,
  });
  await selectSessionByTitle(page, b.title);
  await expect(page.locator('header p').first()).toHaveText(b.title);
  releasePost2();
  await expect(page.getByText('steer boom')).toBeVisible({ timeout: 15_000 });
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  await expect(composer).toHaveValue('steer text');
});
test('a verdict arriving after an A-B-A round trip still restores into A', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const a = await createViaApi(request, `Roundtrip A ${stamp}`);
  const b = await createViaApi(request, `Roundtrip B ${stamp}`);
  let releasePostA!: () => void;
  const postAHeld = new Promise<void>((resolve) => {
    releasePostA = resolve;
  });
  let markPostAInFlight!: () => void;
  const postAInFlight = new Promise<void>((resolve) => {
    markPostAInFlight = resolve;
  });
  await page.route(`**/api/sessions/${a.id}/messages`, async (route) => {
    markPostAInFlight();
    await postAHeld;
    return route.fulfill({ status: 500, json: { error: 'boom a' } });
  });
  await page.route(`**/api/sessions/${b.id}/messages`, (route) =>
    route.fulfill({ status: 500, json: { error: 'boom b' } }),
  );
  let armResync = false;
  let releaseResync!: () => void;
  const resyncHeld = new Promise<void>((resolve) => {
    releaseResync = resolve;
  });
  let markResyncInFlight!: () => void;
  const resyncInFlight = new Promise<void>((resolve) => {
    markResyncInFlight = resolve;
  });
  let resyncHeldOnce = false;
  await page.route(`**/api/sessions/${a.id}`, async (route) => {
    if (route.request().method() === 'GET' && armResync && !resyncHeldOnce) {
      resyncHeldOnce = true;
      markResyncInFlight();
      await resyncHeld;
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  armResync = true;

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('prompt A');
  await composer.press('Enter');
  await postAInFlight;
  releasePostA();
  await expect(page.locator('[role="alert"]:has-text("boom a")')).toBeVisible({
    timeout: 15_000,
  });
  await resyncInFlight;

  // Round trip A -> B -> A while A's verdict is held; B also sends and
  // fails in between (its own verdict must not suppress A's).
  await selectSessionByTitle(page, b.title);
  await expect(page.locator('header p').first()).toHaveText(b.title);
  await composer.fill('prompt B');
  await composer.press('Enter');
  await expect(composer).toHaveValue('prompt B', { timeout: 15_000 });
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);

  releaseResync();
  await expect(composer).toHaveValue('prompt A', { timeout: 15_000 });

  await selectSessionByTitle(page, b.title);
  await expect(page.locator('header p').first()).toHaveText(b.title);
  await expect(composer).toHaveValue('prompt B');
});

test('a same-session refresh cannot overwrite a send started during it', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const a = await createViaApi(request, `Refreshrace ${Date.now()}`);
  let releasePost!: () => void;
  const postHeld = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  let markPostInFlight!: () => void;
  const postInFlight = new Promise<void>((resolve) => {
    markPostInFlight = resolve;
  });
  let held = false;
  await page.route(`**/api/sessions/${a.id}/messages`, async (route) => {
    if (!held) {
      held = true;
      markPostInFlight();
      await postHeld;
    }
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: RUN_COMPLETED_BODY,
    });
  });
  let armRefresh = false;
  let releaseRefresh!: () => void;
  const refreshHeld = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  let markRefreshInFlight!: () => void;
  const refreshInFlight = new Promise<void>((resolve) => {
    markRefreshInFlight = resolve;
  });
  let refreshHeldOnce = false;
  await page.route(`**/api/sessions/${a.id}`, async (route) => {
    if (route.request().method() === 'GET' && armRefresh && !refreshHeldOnce) {
      refreshHeldOnce = true;
      markRefreshInFlight();
      await refreshHeld;
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  armRefresh = true;

  // Re-click the active session: the refresh load is held in flight.
  await selectSessionByTitle(page, a.title);
  await refreshInFlight;

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('during refresh');
  await composer.press('Enter');
  await postInFlight;
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });

  releaseRefresh();
  await page.waitForTimeout(500);
  await expect(page.getByText('during refresh')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible();

  releasePost();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
    timeout: 15_000,
  });
});

test('a cleanly ending escalated steer stream restores its text when unpersisted', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const a = await createViaApi(request, `Cleansteer ${Date.now()}`);
  let calls = 0;
  let releasePost1!: () => void;
  const post1Held = new Promise<void>((resolve) => {
    releasePost1 = resolve;
  });
  let markPost1InFlight!: () => void;
  const post1InFlight = new Promise<void>((resolve) => {
    markPost1InFlight = resolve;
  });
  await page.route(`**/api/sessions/${a.id}/messages`, async (route) => {
    calls += 1;
    if (calls === 1) {
      markPost1InFlight();
      await post1Held;
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: RUN_COMPLETED_BODY,
      });
    }
    // Escalated steer whose stream ends cleanly with no events at all.
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: '',
    });
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('main prompt');
  await composer.press('Enter');
  await post1InFlight;
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });

  await composer.fill('steer text');
  await page.getByRole('button', { name: 'Steer', exact: true }).click();
  // The takeover aborts the held main stream (its prompt was never
  // persisted in this mock), so both texts restore exactly once (order
  // between the two finalizers is not guaranteed).
  await expect
    .poll(
      async () => {
        const value = await composer.inputValue();
        return value.includes('main prompt') && value.includes('steer text');
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  await expect(page.getByText('steer text', { exact: true })).toHaveCount(0);

  releasePost1();
});

test('deleting a session with an in-flight load does not resurrect it', async ({ page }) => {
  test.setTimeout(90_000);
  const fakeStats = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    toolCalls: 0,
    turns: 0,
    durationMs: 0,
    costUsd: 0,
  };
  const fakeA = {
    id: 'fake-keep-a',
    title: 'Fake Keep A',
    status: 'idle',
    providerId: 'zai',
    model: 'glm-5.4',
    permissionMode: 'default',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messageCount: 0,
    systemPrompt: null,
    todos: [],
    messages: [],
    stats: fakeStats,
  };
  const fakeB = { ...fakeA, id: 'fake-gone-b', title: 'Fake Gone B' };
  let deletedB = false;
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        json: { sessions: deletedB ? [fakeA] : [fakeA, fakeB] },
      });
    }
    return route.fallback();
  });
  await page.route(`**/api/sessions/${fakeA.id}`, async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ status: 200, json: { session: fakeA } });
    }
    return route.fallback();
  });
  let releaseB!: () => void;
  const bHeld = new Promise<void>((resolve) => {
    releaseB = resolve;
  });
  let markBInFlight!: () => void;
  const bInFlight = new Promise<void>((resolve) => {
    markBInFlight = resolve;
  });
  await page.route(`**/api/sessions/${fakeB.id}`, async (route) => {
    if (route.request().method() === 'GET') {
      markBInFlight();
      await bHeld;
      return route.fulfill({ status: 200, json: { session: fakeB } });
    }
    if (route.request().method() === 'DELETE') {
      deletedB = true;
      return route.fulfill({ status: 200, json: { ok: true } });
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.locator('header p').first()).toHaveText(fakeA.title);
  // Switch to B with its load held, then delete B before it resolves.
  await page.locator(`button:has-text("${fakeB.title}")`).first().click();
  await bInFlight;
  await page.getByRole('button', { name: `Delete ${fakeB.title}` }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
  await expect(page.getByRole('button', { name: `Delete ${fakeB.title}` })).toHaveCount(0, {
    timeout: 15_000,
  });
  releaseB();
  await page.waitForTimeout(500);
  await expect(page.locator('header p').first()).toHaveText(fakeA.title);
});

test('a foreign image-only verdict keeps the draft text and restores attachments', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const a = await createViaApi(request, `Imgforeign A ${stamp}`);
  const b = await createViaApi(request, `Imgforeign B ${stamp}`);
  let releasePost!: () => void;
  const postHeld = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  let markPostInFlight!: () => void;
  const postInFlight = new Promise<void>((resolve) => {
    markPostInFlight = resolve;
  });
  await page.route(`**/api/sessions/${a.id}/messages`, async (route) => {
    markPostInFlight();
    await postHeld;
    return route.fulfill({ status: 500, json: { error: 'boom img' } });
  });
  let armResync = false;
  let releaseResync!: () => void;
  const resyncHeld = new Promise<void>((resolve) => {
    releaseResync = resolve;
  });
  let markResyncInFlight!: () => void;
  const resyncInFlight = new Promise<void>((resolve) => {
    markResyncInFlight = resolve;
  });
  let resyncHeldOnce = false;
  await page.route(`**/api/sessions/${a.id}`, async (route) => {
    if (route.request().method() === 'GET' && armResync && !resyncHeldOnce) {
      resyncHeldOnce = true;
      markResyncInFlight();
      await resyncHeld;
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  armResync = true;

  const composer = page.locator('[data-testid="composer-input"]');
  await page.locator('input[type="file"]').setInputFiles({
    name: 'foreign.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]),
  });
  await expect(page.locator('img[alt="foreign.png"]')).toBeVisible();
  await composer.press('Enter');
  await postInFlight;
  releasePost();
  await expect(page.locator('[role="alert"]:has-text("boom img")')).toBeVisible({
    timeout: 15_000,
  });
  await resyncInFlight;

  await composer.fill('existing draft');
  await selectSessionByTitle(page, b.title);
  await expect(page.locator('header p').first()).toHaveText(b.title);
  releaseResync();
  await page.waitForTimeout(500);

  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  await expect(composer).toHaveValue('existing draft');
  await expect(page.locator('img[alt="foreign.png"]')).toBeVisible();
});

test('a failed session list fetch does not discard the stored prompt verdict', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const a = await createViaApi(request, `Listfail ${Date.now()}`);
  const realA = (await (await request.get(`/api/sessions/${a.id}`)).json()).session as Record<
    string,
    unknown
  >;
  const storedUser = {
    id: 'stored-user-1',
    sessionId: a.id,
    role: 'user',
    content: 'stored prompt',
    meta: {},
    createdAt: new Date().toISOString(),
    toolCalls: [],
  };
  let failList = false;
  await page.route('**/api/sessions', async (route) => {
    if (failList && route.request().method() === 'GET') {
      return route.fulfill({ status: 500, json: { error: 'boom list' } });
    }
    return route.fallback();
  });
  // Lost stream, not a refusal: the prompt may already be stored.
  await page.route(`**/api/sessions/${a.id}/messages`, (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: 'data: {"type":"error","message":"boom stored","fatal":true}\n\n',
    }),
  );
  let armDetail = false;
  await page.route(`**/api/sessions/${a.id}`, async (route) => {
    if (armDetail && route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        json: { session: { ...realA, status: 'idle', messages: [storedUser] } },
      });
    }
    return route.fallback();
  });
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  armDetail = true;
  failList = true;
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('stored prompt');
  await composer.press('Enter');
  // Detail carries the stored prompt despite the list failure.
  await expect(page.getByText('stored prompt')).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(800);
  await expect(composer).toHaveValue('');
});

test('an early stream loss defers restoration while the server run is still going', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const a = await createViaApi(request, `Earlyloss ${Date.now()}`);
  const realA = (await (await request.get(`/api/sessions/${a.id}`)).json()).session as Record<
    string,
    unknown
  >;
  const storedUser = {
    id: 'stored-early-1',
    sessionId: a.id,
    role: 'user',
    content: 'early prompt',
    meta: {},
    createdAt: new Date().toISOString(),
    toolCalls: [],
  };
  await page.route(`**/api/sessions/${a.id}/messages`, (route) =>
    route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: '' }),
  );
  let phase: 'running' | 'error' = 'running';
  let detailGets = 0;
  await page.route(`**/api/sessions/${a.id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    detailGets += 1;
    if (phase === 'running') {
      return route.fulfill({
        status: 200,
        json: { session: { ...realA, status: 'running', messages: [] } },
      });
    }
    return route.fulfill({
      status: 200,
      json: { session: { ...realA, status: 'error', messages: [storedUser] } },
    });
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('early prompt');
  await composer.press('Enter');
  // The stream ended cleanly with no events; the resync snapshot still
  // shows the run going without the prompt. No verdict may restore yet.
  await expect.poll(() => detailGets).toBeGreaterThanOrEqual(2);
  await page.waitForTimeout(800);
  await expect(composer).toHaveValue('');

  phase = 'error';
  await expect(page.locator('[role="alert"]:has-text("The run ended with an error.")')).toBeVisible(
    { timeout: 15_000 },
  );
  await page.waitForTimeout(500);
  await expect(composer).toHaveValue('');
});
