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

/**
 * A send on `sessionId` whose POST fails on release and whose post-error
 * resync detail GET stays held until the test releases it. Arm the resync
 * hold after the session is loaded so the initial load passes through.
 */
function heldFailedSend(page: Page, sessionId: string, resyncFails = false) {
  let releasePost!: () => void;
  const postHeld = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  let markPostInFlight!: () => void;
  const postInFlight = new Promise<void>((resolve) => {
    markPostInFlight = resolve;
  });
  let releaseResync!: () => void;
  const resyncHeld = new Promise<void>((resolve) => {
    releaseResync = resolve;
  });
  let markResyncInFlight!: () => void;
  const resyncInFlight = new Promise<void>((resolve) => {
    markResyncInFlight = resolve;
  });
  let postHeldOnce = false;
  let resyncArmed = false;
  let resyncHeldOnce = false;
  void page.route(`**/api/sessions/${sessionId}/messages`, async (route) => {
    if (!postHeldOnce) {
      postHeldOnce = true;
      markPostInFlight();
      await postHeld;
    }
    return route.fulfill({ status: 500, json: { error: 'boom held send' } });
  });
  void page.route(`**/api/sessions/${sessionId}`, async (route) => {
    if (route.request().method() === 'GET' && resyncArmed && !resyncHeldOnce) {
      resyncHeldOnce = true;
      markResyncInFlight();
      await resyncHeld;
      if (resyncFails) {
        return route.fulfill({ status: 500, json: { error: 'boom resync' } });
      }
    }
    return route.fallback();
  });
  return {
    postInFlight,
    resyncInFlight,
    armResync: () => {
      resyncArmed = true;
    },
    releasePost: () => releasePost(),
    releaseResync: () => releaseResync(),
  };
}
test('a hidden right panel does not refetch the workspace tree', async ({ page, request }) => {
  const session = await createViaApi(request, `Hidden fetch ${Date.now()}`);
  const workspaceRequests: string[] = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.pathname === '/api/workspace') {
      workspaceRequests.push(url.searchParams.get('sessionId') ?? '');
    }
  });
  const countForSession = () => workspaceRequests.filter((id) => id === session.id).length;
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);
  await expect.poll(countForSession).toBeGreaterThan(0);
  // Let the mount plus load-bump fetches settle before snapshotting, so a
  // late initial fetch cannot masquerade as a hidden-panel refetch.
  await page.waitForTimeout(300);
  const beforeHide = countForSession();
  await page.getByRole('button', { name: 'Hide side panel' }).click();
  // A failed send bumps the workspace version during its resync; the hidden
  // panel must not refetch on that bump.
  await page.route(`**/api/sessions/${session.id}/messages`, (route) =>
    route.fulfill({ status: 500, json: { error: 'boom hidden fetch' } }),
  );
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('trigger resync bump');
  await composer.press('Enter');
  await expect(composer).toHaveValue('trigger resync bump', { timeout: 15_000 });
  expect(countForSession()).toBe(beforeHide);
  await page.getByRole('button', { name: 'Show side panel' }).click();
  await expect.poll(countForSession).toBeGreaterThan(beforeHide);
});
test('deleting the failed session clears its load error banner', async ({ page }) => {
  const fake = {
    id: 'fake-load-fail-session',
    title: 'Fake Load Fail',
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
    stats: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      toolCalls: 0,
      turns: 0,
      durationMs: 0,
      costUsd: 0,
    },
  };
  const fakeOther = { ...fake, id: 'fake-other-session', title: 'Fake Other' };
  let deleted = false;
  let otherDeleted = false;
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() === 'GET') {
      const sessions = [...(deleted ? [] : [fake]), ...(otherDeleted ? [] : [fakeOther])];
      return route.fulfill({ status: 200, json: { sessions } });
    }
    return route.fallback();
  });
  await page.route(`**/api/sessions/${fakeOther.id}`, async (route) => {
    if (route.request().method() === 'DELETE') {
      otherDeleted = true;
      return route.fulfill({ status: 200, json: { ok: true } });
    }
    return route.fallback();
  });
  await page.route(`**/api/sessions/${fake.id}`, async (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      return route.fulfill({ status: 500, json: { error: 'boom load' } });
    }
    if (method === 'DELETE') {
      deleted = true;
      return route.fulfill({ status: 200, json: { ok: true } });
    }
    return route.fallback();
  });

  await page.reload();
  const banner = page.locator('[role="alert"]:has-text("Failed to load this session")');
  await expect(banner).toBeVisible();

  // Deleting a different session leaves the failed session's banner alone.
  await page.getByRole('button', { name: `Delete ${fakeOther.title}` }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
  await expect(page.getByRole('button', { name: `Delete ${fakeOther.title}` })).toHaveCount(0, {
    timeout: 15_000,
  });
  await expect(banner).toBeVisible();

  await page.getByRole('button', { name: `Delete ${fake.title}` }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
  await expect(banner).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
});

test('a pending failed send does not restore into the next session', async ({ page, request }) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const a = await createViaApi(request, `Pending A ${stamp}`);
  const b = await createViaApi(request, `Pending B ${stamp}`);
  const realB = (await (await request.get(`/api/sessions/${b.id}`)).json()).session as Record<
    string,
    unknown
  >;
  const fakeUserB = {
    id: 'user-b-prompt',
    sessionId: b.id,
    role: 'user',
    content: 'prompt B',
    meta: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    toolCalls: [],
  };
  let bPollError = false;
  let bArmed = false;
  await page.route(`**/api/sessions/${b.id}`, async (route) => {
    if (route.request().method() !== 'GET' || !bArmed) return route.fallback();
    if (!bPollError) {
      return route.fulfill({
        status: 200,
        json: { session: { ...realB, status: 'running', messages: [fakeUserB] } },
      });
    }
    return route.fulfill({
      status: 200,
      json: { session: { ...realB, status: 'error', messages: [] } },
    });
  });
  const held = heldFailedSend(page, a.id);

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  held.armResync();

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('prompt A');
  await composer.press('Enter');
  await held.postInFlight;
  held.releasePost();
  await expect(page.locator('[role="alert"]:has-text("boom held send")')).toBeVisible({
    timeout: 15_000,
  });

  // Switch while A's resync (and therefore its verdict) is still held. B
  // loads as a running session; A's pending payload must stay in A.
  await held.resyncInFlight;
  bArmed = true;
  await selectSessionByTitle(page, b.title);
  await expect(page.locator('header p').first()).toHaveText(b.title);
  held.releaseResync();
  await page.waitForTimeout(500);

  // B's run now ends in error via polling without persisting its prompt.
  bPollError = true;
  await expect(page.locator('[role="alert"]:has-text("The run ended with an error.")')).toBeVisible(
    { timeout: 15_000 },
  );
  await page.waitForTimeout(500);
  await expect(composer).toHaveValue('');

  // The verdict landed while B was on screen: A's draft is preserved in
  // A's own scope, visible again on return, never leaked into B.
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  await expect(composer).toHaveValue('prompt A');
});

test('a stale resync failure does not error the newly selected running session', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const a = await createViaApi(request, `Resync A ${stamp}`);
  const b = await createViaApi(request, `Resync B ${stamp}`);
  const realB = (await (await request.get(`/api/sessions/${b.id}`)).json()).session as Record<
    string,
    unknown
  >;
  let bArmed = false;
  await page.route(`**/api/sessions/${b.id}`, async (route) => {
    if (route.request().method() !== 'GET' || !bArmed) return route.fallback();
    return route.fulfill({
      status: 200,
      json: { session: { ...realB, status: 'running', messages: [] } },
    });
  });
  const held = heldFailedSend(page, a.id, true);

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  held.armResync();

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('prompt A');
  await composer.press('Enter');
  await held.postInFlight;
  held.releasePost();
  await expect(page.locator('[role="alert"]:has-text("boom held send")')).toBeVisible({
    timeout: 15_000,
  });

  await held.resyncInFlight;
  bArmed = true;
  await selectSessionByTitle(page, b.title);
  await expect(page.locator('header p').first()).toHaveText(b.title);
  const steer = page.getByRole('button', { name: 'Steer', exact: true });
  await expect(steer).toBeVisible({ timeout: 15_000 });

  // A's resync now fails late. Its catch path must not flip B (currently
  // running) into a lost-stream error.
  held.releaseResync();
  await page.waitForTimeout(1_000);
  await expect(page.getByText('Lost the run stream.')).toHaveCount(0);
  await expect(steer).toBeVisible();
});

test('edits made while a switch loads are confirmed before the new session commits', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const a = await createViaApi(request, `Loadedit A ${stamp}`);
  const b = await createViaApi(request, `Loadedit B ${stamp}`);
  let holdB = false;
  let releaseB!: () => void;
  const bHeld = new Promise<void>((resolve) => {
    releaseB = resolve;
  });
  let markBInFlight!: () => void;
  const bInFlight = new Promise<void>((resolve) => {
    markBInFlight = resolve;
  });
  await page.route(`**/api/sessions/${b.id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (holdB) {
      markBInFlight();
      await bHeld;
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page.getByText('session settings')).toBeVisible();
  const prompt = page.locator('label:has-text("System prompt override") textarea');

  // Clean at click time: no prompt. The edit lands while B is loading.
  holdB = true;
  await selectSessionByTitle(page, b.title);
  await bInFlight;
  await prompt.fill('during load edit');
  page.once('dialog', (dialog) => void dialog.dismiss());
  releaseB();
  await expect(
    page.getByText('Stayed on the current session; unsaved run settings were kept.'),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('header p').first()).toHaveText(a.title);
  await expect(prompt).toHaveValue('during load edit');

  // Accepting at click time now switches (both prompts accept).
  page.on('dialog', (dialog) => void dialog.accept());
  await selectSessionByTitle(page, b.title);
  await expect(page.locator('header p').first()).toHaveText(b.title);
  await expect(prompt).toHaveValue('');
});

test('sending while a session switch is in flight is rejected and restored', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const a = await createViaApi(request, `Sendheld A ${stamp}`);
  const b = await createViaApi(request, `Sendheld B ${stamp}`);
  let holdB = false;
  let releaseB!: () => void;
  const bHeld = new Promise<void>((resolve) => {
    releaseB = resolve;
  });
  let markBInFlight!: () => void;
  const bInFlight = new Promise<void>((resolve) => {
    markBInFlight = resolve;
  });
  await page.route(`**/api/sessions/${b.id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (holdB) {
      markBInFlight();
      await bHeld;
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);

  holdB = true;
  await selectSessionByTitle(page, b.title);
  await bInFlight;
  await expect(page.locator('header p').first()).toHaveText(a.title);

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('during switch');
  await composer.press('Enter');
  await expect(page.locator('[role="alert"]:has-text("Session switch in progress")')).toBeVisible({
    timeout: 15_000,
  });
  await expect(composer).toHaveValue('during switch');

  releaseB();
  await expect(page.locator('header p').first()).toHaveText(b.title);
  await expect(composer).toHaveValue('');
});

test('a late resync from a failed send cannot overwrite a newer run', async ({ page, request }) => {
  test.setTimeout(90_000);
  const a = await createViaApi(request, `Lateral ${Date.now()}`);
  let calls = 0;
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
      return route.fulfill({ status: 500, json: { error: 'boom first' } });
    }
    markPost2InFlight();
    await post2Held;
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: 'data: {"type":"run_completed","status":"completed","stats":{"usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15},"toolCalls":0,"turns":1,"durationMs":12}}\n\n',
    });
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
  await composer.fill('first prompt');
  await composer.press('Enter');
  await expect(page.locator('[role="alert"]:has-text("boom first")')).toBeVisible({
    timeout: 15_000,
  });

  // Second send starts optimistically while the first send's resync is
  // still held in its finally.
  await resyncInFlight;
  await composer.fill('second prompt');
  await composer.press('Enter');
  await post2InFlight;
  await expect(page.getByText('second prompt')).toBeVisible();

  await expect(page.getByText('second prompt')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible();

  // B completes while A's resync is still held: completion settles only
  // B's record, leaving A's payload for its later verdict.
  releasePost2();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
    timeout: 15_000,
  });
  releaseResync();
  await expect(composer).toHaveValue('first prompt', { timeout: 15_000 });
});

test('steering does not invalidate the main prompt persistence verdict', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const a = await createViaApi(request, `Verdict ${Date.now()}`);
  const realA = (await (await request.get(`/api/sessions/${a.id}`)).json()).session as Record<
    string,
    unknown
  >;
  const prior = [
    {
      id: 'u-prior',
      sessionId: a.id,
      role: 'user',
      content: 'earlier prompt',
      meta: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      toolCalls: [],
    },
    {
      id: 'a-prior',
      sessionId: a.id,
      role: 'assistant',
      content: 'earlier answer',
      meta: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      toolCalls: [],
    },
  ];
  let phase: 'load' | 'steer' | 'final' = 'load';
  await page.route(`**/api/sessions/${a.id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({
      status: 200,
      json: {
        session: { ...realA, status: phase === 'steer' ? 'running' : 'idle', messages: prior },
      },
    });
  });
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
        body: `data: {"type":"run_started","runId":"r1","sessionId":"${a.id}","model":"m","permissionMode":"default"}\n\ndata: {"type":"error","message":"boom fatal main","fatal":true}\n\n`,
      });
    }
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

  phase = 'steer';
  await composer.fill('steer text');
  await page.getByRole('button', { name: 'Steer', exact: true }).click();
  await expect(composer).toHaveValue('steer text', { timeout: 15_000 });

  phase = 'final';
  releasePost1();
  await expect(page.locator('[role="alert"]:has-text("boom fatal main")')).toBeVisible({
    timeout: 15_000,
  });
  // run_started proved the main prompt persisted (its trimmed settled
  // count must not resurrect it); only the steering text was restored.
  await expect(composer).toHaveValue('steer text', { timeout: 15_000 });
  await page.waitForTimeout(500);
  await expect(composer).toHaveValue('steer text');
});

test('a failed resync after a steering failure still restores the main prompt', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const a = await createViaApi(request, `Steerresync ${Date.now()}`);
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
      return route.fulfill({ status: 500, json: { error: 'boom main' } });
    }
    return route.fulfill({ status: 500, json: { error: 'steer boom' } });
  });
  let failDetail = false;
  await page.route(`**/api/sessions/${a.id}`, async (route) => {
    if (failDetail && route.request().method() === 'GET') {
      return route.fulfill({ status: 500, json: { error: 'boom detail' } });
    }
    return route.fallback();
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

  // Steering fails and its read-only resync fails too: the live main run
  // is undisturbed (no error flip), and the main verdict lands when the
  // main stream itself settles, restoring both texts exactly once.
  failDetail = true;
  await composer.fill('steer text');
  await page.getByRole('button', { name: 'Steer', exact: true }).click();
  await expect(composer).toHaveValue('steer text', { timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });

  releasePost1();
  await expect(page.locator('[role="alert"]:has-text("boom main")')).toBeVisible({
    timeout: 15_000,
  });
  failDetail = false;
  await expect(composer).toHaveValue('steer text\n\nmain prompt', { timeout: 15_000 });
  await expect(page.getByText('steer text', { exact: true })).toHaveCount(0);
});

test('an accepted discard is not remembered after the switch load fails', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const a = await createViaApi(request, `Reprompt A ${stamp}`);
  const b = await createViaApi(request, `Reprompt B ${stamp}`);

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page.getByText('session settings')).toBeVisible();
  const prompt = page.locator('label:has-text("System prompt override") textarea');
  await prompt.fill('dirty once');

  await page.route(`**/api/sessions/${b.id}`, async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ status: 500, json: { error: 'boom b load' } });
    }
    return route.fallback();
  });
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.accept();
  });

  await selectSessionByTitle(page, b.title);
  await expect(page.getByText('boom b load')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('header p').first()).toHaveText(a.title);
  await expect(prompt).toHaveValue('dirty once');

  // The failed switch spent the confirmation: leaving again must ask again.
  await selectSessionByTitle(page, b.title);
  await expect.poll(() => dialogs.length).toBe(2);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  await expect(prompt).toHaveValue('dirty once');
});

test('sending during a delete-replacement load is rejected and restored', async ({ page }) => {
  test.setTimeout(90_000);
  // Mocked backend: the replacement after deleting A is deterministically B,
  // regardless of sessions other parallel tests create.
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
    id: 'fake-del-a',
    title: 'Fake Del A',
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
  const fakeB = { ...fakeA, id: 'fake-del-b', title: 'Fake Del B' };
  let deletedA = false;
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        json: { sessions: deletedA ? [fakeB] : [fakeA, fakeB] },
      });
    }
    return route.fallback();
  });
  await page.route(`**/api/sessions/${fakeA.id}`, async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ status: 200, json: { session: fakeA } });
    }
    if (route.request().method() === 'DELETE') {
      deletedA = true;
      return route.fulfill({ status: 200, json: { ok: true } });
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
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await expect(page.locator('header p').first()).toHaveText(fakeA.title);

  await page.getByRole('button', { name: `Delete ${fakeA.title}` }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
  await bInFlight;

  const composer = page.locator('[data-testid="composer-input"]');
  await page.locator('input[type="file"]').setInputFiles({
    name: 'during-load.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]),
  });
  await expect(page.locator('img[alt="during-load.png"]')).toBeVisible();
  await composer.fill('during delete load');
  await composer.press('Enter');
  await expect(page.locator('[role="alert"]:has-text("Session is still loading")')).toBeVisible({
    timeout: 15_000,
  });
  await expect(composer).toHaveValue('during delete load');
  await expect(page.locator('img[alt="during-load.png"]')).toBeVisible();

  releaseB();
  await expect(page.locator('header p').first()).toHaveText(fakeB.title);
  // The draft was typed under the preset replacement id, so it survives
  // into that session's composer scope once the load lands.
  await expect(composer).toHaveValue('during delete load');
});
