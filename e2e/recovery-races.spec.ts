import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test';

type SSEEvent = Record<string, unknown>;

function toSse(events: SSEEvent[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
}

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

async function createSessionViaUi(page: Page): Promise<{ id: string; title: string }> {
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await page.locator('button:has-text("New session")').first().click();
  const body = (await (await createdResponse).json()) as {
    session: { id: string; title: string };
  };
  createdSessionIds.push(body.session.id);
  return body.session;
}

async function selectSessionByTitle(page: Page, title: string): Promise<void> {
  await page.locator(`button:has-text("${title}")`).first().click();
}

function mockMessagesStream(page: Page, sessionId: string, events: SSEEvent[]): void {
  void page.route(`**/api/sessions/${sessionId}/messages`, (route: Route) =>
    route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: toSse(events),
    }),
  );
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

test('a deferred /init verdict restores its submission text', async ({ page, request }) => {
  const session = await createViaApi(request, `Init deferred ${Date.now()}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);
  // A lost stream (200 + fatal event), not an HTTP refusal: only the
  // ambiguous path defers to the watch while detail reads are held.
  await page.route(`**/api/sessions/${session.id}/messages`, (route) =>
    route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: 'data: {"type":"error","message":"boom deferred init","fatal":true}\n\n',
    }),
  );
  // Hold every detail read at 500 so the resync cannot settle the send:
  // the verdict defers to the detached watch. Releasing lets the next
  // tick observe the terminal transcript without the prompt.
  let releaseDetail = false;
  let counting = false;
  let countedRequests = 0;
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (!releaseDetail && route.request().method() === 'GET') {
      if (counting) countedRequests += 1;
      return route.fulfill({ status: 500, json: { error: 'detail held' } });
    }
    return route.fallback();
  });

  await page.locator('input[type="file"]').setInputFiles({
    name: 'keep-deferred.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x13]),
  });
  await expect(page.locator('img[alt="keep-deferred.png"]')).toHaveCount(1);

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('/init');
  await composer.press('Enter');
  await expect(page.locator('[role="alert"]:has-text("boom deferred init")')).toBeVisible();
  await expect(composer).toHaveValue('', { timeout: 15_000 });
  // While the send is owned and deferred, exactly one loop should fetch
  // the detail (the UI poller, delivering to the watch): about one
  // request per 2.5s tick, not two.
  counting = true;
  const countStart = Date.now();
  await expect
    .poll(() => Date.now() - countStart, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(8000);
  counting = false;
  expect(countedRequests).toBeLessThanOrEqual(5);
  releaseDetail = true;
  await expect(composer).toHaveValue('/init', { timeout: 15_000 });
  // The attachment never left the composer, so the restored text does
  // not duplicate it.
  await expect(page.locator('img[alt="keep-deferred.png"]')).toHaveCount(1);
});

test('a failed post-stop detail fetch still refreshes the transcript via polling', async ({
  page,
}) => {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-abort';
  const now = new Date().toISOString();
  const userMessage = {
    id: 'user-abort',
    sessionId: session.id,
    role: 'user',
    content: 'long running',
    meta: {},
    createdAt: now,
    toolCalls: [],
  };
  const runningDetail = {
    ...session,
    title: 'long running',
    status: 'running',
    messageCount: 2,
    todos: [],
    messages: [
      userMessage,
      {
        id: messageId,
        sessionId: session.id,
        role: 'assistant',
        content: 'Working slowly…',
        meta: { usage: RUN_STATS.usage },
        createdAt: now,
        toolCalls: [],
      },
    ],
  };
  const stoppedDetail = {
    ...runningDetail,
    status: 'aborted',
    messages: [
      userMessage,
      {
        id: messageId,
        sessionId: session.id,
        role: 'assistant',
        content: 'Stopped partial answer',
        meta: { usage: RUN_STATS.usage },
        createdAt: now,
        toolCalls: [],
      },
    ],
  };
  // Detail reads fail after the abort lands until the test releases
  // them, so stop's own fetch fails and polling must apply the snapshot.
  let abortPosted = false;
  let releaseDetail = false;
  let detailFailures = 0;
  await page.route(`**/api/sessions/${session.id}`, (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (!abortPosted) return route.fulfill({ status: 200, json: { session: runningDetail } });
    if (!releaseDetail) {
      detailFailures += 1;
      return route.fulfill({ status: 500, json: { error: 'detail held' } });
    }
    return route.fulfill({ status: 200, json: { session: stoppedDetail } });
  });
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: 'run-6',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'auto',
    },
    { type: 'turn_started', turn: 1, maxTurns: 40 },
    { type: 'assistant_start', messageId, turn: 1 },
    { type: 'text_delta', messageId, delta: 'Working slowly…' },
    {
      type: 'assistant_end',
      messageId,
      content: 'Working slowly…',
      toolCalls: [],
      usage: RUN_STATS.usage,
    },
  ]);
  await page.route('**/api/sessions/*/abort', (route: Route) => {
    abortPosted = true;
    return route.fulfill({ status: 200, json: { ok: true } });
  });
  await page.locator('[data-testid="composer-input"]').fill('long running');
  await page.locator('[data-testid="composer-input"]').press('Enter');
  await expect(page.getByText('Working slowly…')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByRole('button', { name: 'Stop' })).toBeHidden({ timeout: 15_000 });
  // Two failures guarantee stop's own fetch (500ms after the abort) is
  // among them, so only the restarted polling can apply the snapshot.
  await expect.poll(() => detailFailures, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
  releaseDetail = true;
  await expect(page.getByText('Stopped partial answer')).toBeVisible({ timeout: 15_000 });
  // The terminal snapshot ends streaming: no cursor, usage metadata back.
  await expect(page.locator('.cursor-blink')).toHaveCount(0);
  await expect(page.getByText('10 in', { exact: true })).toBeVisible();
});

test('a lost stream settled by polling clears the streaming cursor', async ({ page }) => {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-recover';
  const now = new Date().toISOString();
  const completedDetail = {
    ...session,
    title: 'recovering',
    status: 'completed',
    messageCount: 2,
    todos: [],
    messages: [
      {
        id: 'user-recover',
        sessionId: session.id,
        role: 'user',
        content: 'recovering prompt',
        meta: {},
        createdAt: now,
        toolCalls: [],
      },
      {
        id: messageId,
        sessionId: session.id,
        role: 'assistant',
        content: 'Recovering answer',
        meta: { usage: RUN_STATS.usage },
        createdAt: now,
        toolCalls: [],
      },
    ],
  };
  // Hold detail reads so the finalizer's resync cannot settle the send;
  // releasing lets polling apply the terminal snapshot.
  let releaseDetail = false;
  await page.route(`**/api/sessions/${session.id}`, (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (!releaseDetail) return route.fulfill({ status: 500, json: { error: 'detail held' } });
    return route.fulfill({ status: 200, json: { session: completedDetail } });
  });
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: 'run-7',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'auto',
    },
    { type: 'turn_started', turn: 1, maxTurns: 40 },
    { type: 'assistant_start', messageId, turn: 1 },
    { type: 'text_delta', messageId, delta: 'Recovering answer' },
    {
      type: 'assistant_end',
      messageId,
      content: 'Recovering answer',
      toolCalls: [],
      usage: RUN_STATS.usage,
    },
  ]);
  await page.locator('[data-testid="composer-input"]').fill('recovering prompt');
  await page.locator('[data-testid="composer-input"]').press('Enter');
  await expect(page.getByText('Recovering answer')).toBeVisible({ timeout: 15_000 });
  releaseDetail = true;
  await expect(page.getByText('10 in', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.cursor-blink')).toHaveCount(0);
});

async function holdSessionCreation(page: Page): Promise<{
  inFlight: Promise<void>;
  release: () => void;
}> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markInFlight!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    markInFlight = resolve;
  });
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    markInFlight();
    await held;
    return route.continue();
  });
  return { inFlight, release };
}

const dupPng = {
  name: 'dup.png',
  mimeType: 'image/png',
  buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x07]),
};

test('an identical attachment added during creation adopts into the new session', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `Attach adopt ${Date.now()}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);
  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles(dupPng);
  await expect(page.locator('img[alt="dup.png"]')).toHaveCount(1);

  const creation = await holdSessionCreation(page);
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await page.locator('button:has-text("New session")').first().click();
  await creation.inFlight;
  await fileInput.setInputFiles(dupPng);
  await expect(page.locator('img[alt="dup.png"]')).toHaveCount(2);
  creation.release();
  const createdId = ((await (await createdResponse).json()) as { session: { id: string } }).session
    .id;
  createdSessionIds.push(createdId);

  // The copy added during the window followed into the created session;
  // the pre-click copy stayed with the old draft.
  await expect(page.locator('img[alt="dup.png"]')).toHaveCount(1, { timeout: 15_000 });
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('img[alt="dup.png"]')).toHaveCount(1);
});

test('an attachment removed and reattached during creation adopts into the new session', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `Attach reattach ${Date.now()}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);

  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles(dupPng);
  await expect(page.locator('img[alt="dup.png"]')).toHaveCount(1);

  const creation = await holdSessionCreation(page);
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await page.locator('button:has-text("New session")').first().click();
  await creation.inFlight;
  await page.getByRole('button', { name: 'Remove dup.png' }).click();
  await expect(page.locator('img[alt="dup.png"]')).toHaveCount(0);
  await fileInput.setInputFiles(dupPng);
  await expect(page.locator('img[alt="dup.png"]')).toHaveCount(1);
  creation.release();
  const createdId = ((await (await createdResponse).json()) as { session: { id: string } }).session
    .id;
  createdSessionIds.push(createdId);

  await expect(page.locator('img[alt="dup.png"]')).toHaveCount(1, { timeout: 15_000 });
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('img[alt="dup.png"]')).toHaveCount(0);
});

test('a local slash command keeps attached images in the composer', async ({ page, request }) => {
  const session = await createViaApi(request, `Slash keep ${Date.now()}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);

  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles({
    name: 'keep.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x11]),
  });
  await expect(page.locator('img[alt="keep.png"]')).toBeVisible();

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('/help');
  await composer.press('Enter');
  await expect(page.getByText('slash commands are text-only')).toBeVisible();
  await expect(page.locator('img[alt="keep.png"]')).toBeVisible();
  await expect(composer).toHaveValue('');
});

test('a successful /init keeps attached images in the composer', async ({ page, request }) => {
  const session = await createViaApi(request, `Init keep ${Date.now()}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: 'run-init-keep',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'auto',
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
  ]);

  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles({
    name: 'keep-init.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x12]),
  });
  await expect(page.locator('img[alt="keep-init.png"]')).toBeVisible();

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('/init');
  await composer.press('Enter');
  await expect(page.getByText('slash commands are text-only')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.locator('img[alt="keep-init.png"]')).toBeVisible();
});

test('a queued steer missing from the terminal transcript restores its text', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `Steer lost ${Date.now()}`);
  const now = new Date().toISOString();
  const userMessage = {
    id: 'user-main-steer',
    sessionId: session.id,
    role: 'user',
    content: 'main prompt',
    meta: {},
    createdAt: now,
    toolCalls: [],
  };
  const assistantMessage = {
    id: 'assistant-main-steer',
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
  const terminalDetail = { ...runningDetail, status: 'completed' };
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);

  let releaseTerminal = false;
  await page.route(`**/api/sessions/${session.id}`, (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({
      status: 200,
      json: { session: releaseTerminal ? terminalDetail : runningDetail },
    });
  });
  // First POST streams the main run; the steer POST only queues it.
  // Hold the main stream until the steer is queued so the finalizer
  // resync cannot race the steer's optimistic append.
  let releaseStream!: () => void;
  const streamHeld = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  let markMainInFlight!: () => void;
  const mainInFlight = new Promise<void>((resolve) => {
    markMainInFlight = resolve;
  });
  let posts = 0;
  await page.route(`**/api/sessions/${session.id}/messages`, async (route: Route) => {
    posts += 1;
    if (posts === 1) {
      markMainInFlight();
      await streamHeld;
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: toSse([
          {
            type: 'run_started',
            runId: 'run-steer-lost',
            sessionId: session.id,
            model: 'glm-4-plus',
            permissionMode: 'auto',
          },
          { type: 'turn_started', turn: 1, maxTurns: 40 },
          { type: 'assistant_start', messageId: 'assistant-main-steer', turn: 1 },
          { type: 'text_delta', messageId: 'assistant-main-steer', delta: 'Working slowly…' },
          {
            type: 'assistant_end',
            messageId: 'assistant-main-steer',
            content: 'Working slowly…',
            toolCalls: [],
            usage: RUN_STATS.usage,
          },
        ]),
      });
    }
    return route.fulfill({ status: 200, json: { ok: true, queued: true } });
  });

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('main prompt');
  await composer.press('Enter');
  await mainInFlight;
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });

  await composer.fill('steer me please');
  await composer.press('Enter');
  await expect(page.getByText('steer me please').first()).toBeVisible({ timeout: 15_000 });

  // Let the held stream end without run_completed, then release the
  // terminal snapshot. It never gained the steer message (its
  // persistence failed server-side): the deferred verdict must restore
  // the steer text into the composer instead of losing it.
  releaseStream();
  await expect(page.getByText('Working slowly…').first()).toBeVisible({ timeout: 15_000 });
  releaseTerminal = true;
  await expect(composer).toHaveValue('steer me please', { timeout: 15_000 });
});

test('an identical queued steer before assistant_start does not borrow the main prompt copy', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const session = await createViaApi(request, `Steer same ${Date.now()}`);
  const now = new Date().toISOString();
  const userMessage = {
    id: 'user-main-same',
    sessionId: session.id,
    role: 'user',
    content: 'continue',
    meta: {},
    createdAt: now,
    toolCalls: [],
  };
  const assistantMessage = {
    id: 'assistant-main-same',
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
  const terminalDetail = { ...runningDetail, status: 'completed' };

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);

  // Hold the main POST (and therefore assistant_start) while the steer is
  // queued: at steer time the main prompt exists only as the local
  // optimistic copy, which is exactly the evidence hole under test.
  let releaseStream!: () => void;
  const streamHeld = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  let markMainInFlight!: () => void;
  const mainInFlight = new Promise<void>((resolve) => {
    markMainInFlight = resolve;
  });
  let posts = 0;
  await page.route(`**/api/sessions/${session.id}/messages`, async (route: Route) => {
    posts += 1;
    if (posts === 1) {
      markMainInFlight();
      await streamHeld;
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: toSse([
          {
            type: 'run_started',
            runId: 'run-steer-same',
            sessionId: session.id,
            model: 'glm-4-plus',
            permissionMode: 'auto',
          },
          { type: 'turn_started', turn: 1, maxTurns: 40 },
          { type: 'assistant_start', messageId: 'assistant-main-same', turn: 1 },
          { type: 'text_delta', messageId: 'assistant-main-same', delta: 'Working slowly…' },
          {
            type: 'assistant_end',
            messageId: 'assistant-main-same',
            content: 'Working slowly…',
            toolCalls: [],
            usage: RUN_STATS.usage,
          },
          {
            type: 'run_completed',
            status: 'completed',
            stats: {
              usage: RUN_STATS.usage,
              toolCalls: 0,
              turns: 1,
              durationMs: RUN_STATS.durationMs,
            },
          },
        ]),
      });
    }
    return route.fulfill({ status: 200, json: { ok: true, queued: true } });
  });

  let releaseTerminal = false;
  let counting = false;
  let detailRequests = 0;
  await page.route(`**/api/sessions/${session.id}`, (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (counting) detailRequests += 1;
    return route.fulfill({
      status: 200,
      json: { session: releaseTerminal ? terminalDetail : runningDetail },
    });
  });

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('continue');
  await composer.press('Enter');
  await mainInFlight;
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });

  await composer.fill('continue');
  await composer.press('Enter');
  await expect(page.getByText('continue').first()).toBeVisible({ timeout: 15_000 });

  // The queued steer watch must stay dormant beside the healthy held
  // stream: no detail fetches while no verdict can settle yet.
  counting = true;
  const countStart = Date.now();
  await expect
    .poll(() => Date.now() - countStart, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(6000);
  counting = false;
  expect(detailRequests).toBe(0);

  // Let the stream complete cleanly: the main prompt settles from its
  // completion proof (no main watch remains to claim its copy), the
  // finalizer activates the dormant steer watch, and the terminal
  // transcript has the main copy only (the steer insert failed
  // server-side): exactly one "continue" draft must come back.
  releaseTerminal = true;
  releaseStream();
  await expect(page.getByText('Working slowly…').first()).toBeVisible({ timeout: 15_000 });
  await expect(composer).toHaveValue('continue', { timeout: 15_000 });
});
