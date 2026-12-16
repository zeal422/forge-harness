import { expect, test, type APIRequestContext, type Route } from '@playwright/test';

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

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
});

test.afterAll(async ({ request }) => {
  for (const id of createdSessionIds) {
    await request.delete(`/api/sessions/${id}`).catch(() => undefined);
  }
});

test('a stale finalizer does not wake dormant watches of a newer stream', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const session = await createViaApi(request, `StaleFin ${Date.now()}`);
  const now = new Date().toISOString();
  const user1 = {
    id: 'u1',
    sessionId: session.id,
    role: 'user',
    content: 'first prompt',
    meta: {},
    createdAt: now,
    toolCalls: [],
  };
  const assistant1 = {
    id: 'a1',
    sessionId: session.id,
    role: 'assistant',
    content: 'First answer',
    meta: { usage: RUN_STATS.usage },
    createdAt: now,
    toolCalls: [],
  };
  const user2 = { ...user1, id: 'u2', content: 'second prompt' };
  const assistant2 = { ...assistant1, id: 'a2', content: 'Second answer' };
  const base = { ...session, title: session.title, todos: [] };
  const running1 = { ...base, status: 'running', messageCount: 2, messages: [user1, assistant1] };
  const running2 = {
    ...base,
    status: 'running',
    messageCount: 3,
    messages: [user1, assistant1, user2],
  };
  const terminal = {
    ...base,
    status: 'completed',
    messageCount: 4,
    messages: [user1, assistant1, user2, assistant2],
  };

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${session.title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(session.title);

  // Hold only the first finalizer resync: its stream has already ended
  // (run_completed processed, UI back to Send) but the finalizer is
  // still awaiting this fetch when the newer send starts.
  let releaseResync!: () => void;
  const resyncHeld = new Promise<void>((resolve) => {
    releaseResync = resolve;
  });
  let markResyncInFlight!: () => void;
  const resyncInFlight = new Promise<void>((resolve) => {
    markResyncInFlight = resolve;
  });
  let resyncHeldOnce = false;
  let phase: 'running1' | 'running2' | 'terminal' = 'running1';
  let counting = false;
  let detailRequests = 0;
  await page.route(`**/api/sessions/${session.id}`, async (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (counting) detailRequests += 1;
    if (!resyncHeldOnce) {
      resyncHeldOnce = true;
      markResyncInFlight();
      await resyncHeld;
    }
    const detail = phase === 'terminal' ? terminal : phase === 'running2' ? running2 : running1;
    return route.fulfill({ status: 200, json: { session: detail } });
  });

  let releaseStream2!: () => void;
  const stream2Held = new Promise<void>((resolve) => {
    releaseStream2 = resolve;
  });
  let markPost2InFlight!: () => void;
  const post2InFlight = new Promise<void>((resolve) => {
    markPost2InFlight = resolve;
  });
  let posts = 0;
  await page.route(`**/api/sessions/${session.id}/messages`, async (route: Route) => {
    posts += 1;
    if (posts === 1) {
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: toSse([
          {
            type: 'run_started',
            runId: 'run-1',
            sessionId: session.id,
            model: 'glm-4-plus',
            permissionMode: 'auto',
          },
          { type: 'assistant_start', messageId: 'a1', turn: 1 },
          { type: 'text_delta', messageId: 'a1', delta: 'First answer' },
          {
            type: 'assistant_end',
            messageId: 'a1',
            content: 'First answer',
            toolCalls: [],
            usage: RUN_STATS.usage,
          },
          {
            type: 'run_completed',
            status: 'completed',
            stats: { usage: RUN_STATS.usage, toolCalls: 0, turns: 1, durationMs: 12 },
          },
        ]),
      });
    }
    if (posts === 2) {
      markPost2InFlight();
      await stream2Held;
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: toSse([
          {
            type: 'run_started',
            runId: 'run-2',
            sessionId: session.id,
            model: 'glm-4-plus',
            permissionMode: 'auto',
          },
          { type: 'assistant_start', messageId: 'a2', turn: 1 },
          { type: 'text_delta', messageId: 'a2', delta: 'Second answer' },
          {
            type: 'assistant_end',
            messageId: 'a2',
            content: 'Second answer',
            toolCalls: [],
            usage: RUN_STATS.usage,
          },
          {
            type: 'run_completed',
            status: 'completed',
            stats: { usage: RUN_STATS.usage, toolCalls: 0, turns: 1, durationMs: 12 },
          },
        ]),
      });
    }
    return route.fulfill({ status: 200, json: { ok: true, queued: true } });
  });

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('first prompt');
  await composer.press('Enter');
  await expect(page.getByText('First answer')).toBeVisible({ timeout: 15_000 });
  await resyncInFlight;

  // The newer send starts and queues a steer (dormant watch) while the
  // first finalizer is still suspended in its resync.
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
    timeout: 15_000,
  });
  phase = 'running2';
  await composer.fill('second prompt');
  await composer.press('Enter');
  await post2InFlight;
  await composer.fill('steer second run');
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await composer.press('Enter');
  await expect(page.getByText('steer second run').first()).toBeVisible({ timeout: 15_000 });

  // Releasing the stale resync runs the first finalizer now. It must
  // not activate the newer run's dormant watch: no detail fetches may
  // happen beside the still-held healthy second stream.
  counting = true;
  releaseResync();
  const countStart = Date.now();
  await expect
    .poll(() => Date.now() - countStart, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(6000);
  counting = false;
  expect(detailRequests).toBe(0);

  // The second stream's own finalizer activates its watch; the
  // terminal transcript lacks the steer, so its text restores.
  phase = 'terminal';
  releaseStream2();
  await expect(page.getByText('Second answer')).toBeVisible({ timeout: 15_000 });
  await expect(composer).toHaveValue('steer second run', { timeout: 15_000 });
});

test('stopping a reloaded running session settles a dormant queued steer promptly', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const session = await createViaApi(request, `ReloadHalt ${Date.now()}`);
  const now = new Date().toISOString();
  const userMessage = {
    id: 'u-reload',
    sessionId: session.id,
    role: 'user',
    content: 'running prompt',
    meta: {},
    createdAt: now,
    toolCalls: [],
  };
  const assistantMessage = {
    id: 'a-reload',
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
  // The abort lands server-side (idle), but the queued steer insert
  // failed, so the terminal transcript still has no steer copy.
  const terminalDetail = { ...runningDetail, status: 'idle' };

  // Register the detail mock before selecting: the load commits a
  // running session with UI polling and no local stream, like a reload.
  let abortPosted = false;
  await page.route(`**/api/sessions/${session.id}`, (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({
      status: 200,
      json: { session: abortPosted ? terminalDetail : runningDetail },
    });
  });
  await page.route(`**/api/sessions/${session.id}/messages`, (route: Route) =>
    route.fulfill({ status: 200, json: { ok: true, queued: true } }),
  );
  await page.route(`**/api/sessions/${session.id}/abort`, (route: Route) => {
    abortPosted = true;
    return route.fulfill({ status: 200, json: { ok: true } });
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${session.title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(session.title);
  await expect(page.getByText('Working slowly…')).toBeVisible({ timeout: 15_000 });

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('steer after reload');
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await composer.press('Enter');
  await expect(page.getByText('steer after reload').first()).toBeVisible({ timeout: 15_000 });

  // Let at least one UI poll tick deliver the running snapshot to the
  // dormant watch, so Stop (which clears the poller) is the only path
  // left to settle it besides the 30-second fallback.
  const steerAt = Date.now();
  await expect.poll(() => Date.now() - steerAt, { timeout: 15_000 }).toBeGreaterThanOrEqual(3000);

  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  // The stop snapshot settles the watch immediately: the failed steer
  // text comes back in well under the fallback interval.
  await expect(composer).toHaveValue('steer after reload', { timeout: 10_000 });
});

test('stop restarts polling when the post-stop snapshot is still running', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const session = await createViaApi(request, `UnwindHalt ${Date.now()}`);
  const now = new Date().toISOString();
  const userMessage = {
    id: 'u-unwind',
    sessionId: session.id,
    role: 'user',
    content: 'unwinding prompt',
    meta: {},
    createdAt: now,
    toolCalls: [],
  };
  const runningAssistant = {
    id: 'a-unwind',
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
    messages: [userMessage, runningAssistant],
  };
  const terminalDetail = {
    ...runningDetail,
    status: 'idle',
    messages: [userMessage, { ...runningAssistant, content: 'Final unwound answer' }],
  };

  // Abort succeeds at once, but the server keeps reporting running
  // (unwinding past abort) until the test releases the terminal detail.
  let abortPosted = false;
  let releaseTerminal = false;
  let postAbortRequests = 0;
  await page.route(`**/api/sessions/${session.id}`, (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (abortPosted) postAbortRequests += 1;
    return route.fulfill({
      status: 200,
      json: { session: releaseTerminal ? terminalDetail : runningDetail },
    });
  });
  await page.route(`**/api/sessions/${session.id}/abort`, (route: Route) => {
    abortPosted = true;
    return route.fulfill({ status: 200, json: { ok: true } });
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${session.title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(session.title);
  await expect(page.getByText('Working slowly…')).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  // Stop's own post-delay GET lands on the still-running snapshot.
  await expect.poll(() => postAbortRequests, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
  await expect(page.getByText('Working slowly…')).toBeVisible();

  // Polling restarted by the still-running snapshot must observe the
  // terminal detail and converge the transcript to it.
  releaseTerminal = true;
  await expect(page.getByText('Final unwound answer')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Working slowly…')).toHaveCount(0);
});

test('stop settles a dormant steer even when ownership moves during its fetch', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const sessionA = await createViaApi(request, `ReloadMove ${Date.now()}`);
  const sessionB = await createViaApi(request, `OtherPane ${Date.now()}`);
  const now = new Date().toISOString();
  const userMessage = {
    id: 'u-move',
    sessionId: sessionA.id,
    role: 'user',
    content: 'running prompt',
    meta: {},
    createdAt: now,
    toolCalls: [],
  };
  const assistantMessage = {
    id: 'a-move',
    sessionId: sessionA.id,
    role: 'assistant',
    content: 'Working slowly…',
    meta: { usage: RUN_STATS.usage },
    createdAt: now,
    toolCalls: [],
  };
  const runningDetail = {
    ...sessionA,
    title: sessionA.title,
    status: 'running',
    messageCount: 2,
    todos: [],
    messages: [userMessage, assistantMessage],
  };
  const terminalDetail = { ...runningDetail, status: 'idle' };

  // Hold only the stop handler's post-delay GET for session A.
  let abortPosted = false;
  let stopGetHeldOnce = false;
  let releaseStopGet!: () => void;
  const stopGetHeld = new Promise<void>((resolve) => {
    releaseStopGet = resolve;
  });
  let markStopGetInFlight!: () => void;
  const stopGetInFlight = new Promise<void>((resolve) => {
    markStopGetInFlight = resolve;
  });
  await page.route(`**/api/sessions/${sessionA.id}`, async (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (abortPosted && !stopGetHeldOnce) {
      stopGetHeldOnce = true;
      markStopGetInFlight();
      await stopGetHeld;
    }
    return route.fulfill({
      status: 200,
      json: { session: abortPosted ? terminalDetail : runningDetail },
    });
  });
  await page.route(`**/api/sessions/${sessionA.id}/messages`, (route: Route) =>
    route.fulfill({ status: 200, json: { ok: true, queued: true } }),
  );
  await page.route(`**/api/sessions/${sessionA.id}/abort`, (route: Route) => {
    abortPosted = true;
    return route.fulfill({ status: 200, json: { ok: true } });
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${sessionA.title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(sessionA.title);
  await expect(page.getByText('Working slowly…')).toBeVisible({ timeout: 15_000 });

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('steer before switch');
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await composer.press('Enter');
  await expect(page.getByText('steer before switch').first()).toBeVisible({ timeout: 15_000 });
  const steerAt = Date.now();
  await expect.poll(() => Date.now() - steerAt, { timeout: 15_000 }).toBeGreaterThanOrEqual(3000);

  // Stop, then move ownership to session B while the stop detail fetch
  // is held. The discarded-for-screen snapshot must still settle the
  // stopped session's dormant watch (scoped delivery), restoring the
  // failed steer into A's draft well before the 30s fallback.
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await stopGetInFlight;
  await page.locator(`button:has-text("${sessionB.title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(sessionB.title);
  releaseStopGet();

  await page.locator(`button:has-text("${sessionA.title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(sessionA.title);
  await expect(composer).toHaveValue('steer before switch', { timeout: 10_000 });
});

test('a queued steer ack landing after its finalizer still settles promptly', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const session = await createViaApi(request, `LateAck ${Date.now()}`);
  const now = new Date().toISOString();
  const userMessage = {
    id: 'u-late',
    sessionId: session.id,
    role: 'user',
    content: 'main prompt',
    meta: {},
    createdAt: now,
    toolCalls: [],
  };
  const assistantMessage = {
    id: 'a-late',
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
  await page.locator(`button:has-text("${session.title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(session.title);

  let releaseTerminal = false;
  await page.route(`**/api/sessions/${session.id}`, (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({
      status: 200,
      json: { session: releaseTerminal ? terminalDetail : runningDetail },
    });
  });

  // Hold the main stream, then hold the steer ack past stream end: the
  // finalizer activates (and records the generation ended) before the
  // queued watch is even registered.
  let releaseStream!: () => void;
  const streamHeld = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  let markMainInFlight!: () => void;
  const mainInFlight = new Promise<void>((resolve) => {
    markMainInFlight = resolve;
  });
  let releaseAck!: () => void;
  const ackHeld = new Promise<void>((resolve) => {
    releaseAck = resolve;
  });
  let markSteerInFlight!: () => void;
  const steerInFlight = new Promise<void>((resolve) => {
    markSteerInFlight = resolve;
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
            runId: 'run-late',
            sessionId: session.id,
            model: 'glm-4-plus',
            permissionMode: 'auto',
          },
          { type: 'assistant_start', messageId: 'a-late', turn: 1 },
          { type: 'text_delta', messageId: 'a-late', delta: 'Working slowly…' },
          {
            type: 'assistant_end',
            messageId: 'a-late',
            content: 'Working slowly…',
            toolCalls: [],
            usage: RUN_STATS.usage,
          },
          {
            type: 'run_completed',
            status: 'completed',
            stats: { usage: RUN_STATS.usage, toolCalls: 0, turns: 1, durationMs: 12 },
          },
        ]),
      });
    }
    markSteerInFlight();
    await ackHeld;
    return route.fulfill({ status: 200, json: { ok: true, queued: true } });
  });

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('main prompt');
  await composer.press('Enter');
  await mainInFlight;
  await composer.fill('late steer text');
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await composer.press('Enter');
  await steerInFlight;

  // End the main stream; its finalizer runs activation with no watch
  // registered yet. Give it ample time to record the ended generation.
  releaseTerminal = true;
  releaseStream();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
    timeout: 15_000,
  });
  const endedAt = Date.now();
  await expect.poll(() => Date.now() - endedAt, { timeout: 15_000 }).toBeGreaterThanOrEqual(2000);

  // The ack finally lands: the watch registers against an ended
  // generation and must start active, settling from the terminal
  // snapshot (which lacks the steer) well before the 30s fallback.
  releaseAck();
  await expect(composer).toHaveValue('late steer text', { timeout: 10_000 });
});

test('a failed post-stop detail still activates stopped watches after switching away', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const sessionA = await createViaApi(request, `CatchMove ${Date.now()}`);
  const sessionB = await createViaApi(request, `CatchPane ${Date.now()}`);
  const now = new Date().toISOString();
  const userMessage = {
    id: 'u-catch',
    sessionId: sessionA.id,
    role: 'user',
    content: 'running prompt',
    meta: {},
    createdAt: now,
    toolCalls: [],
  };
  const assistantMessage = {
    id: 'a-catch',
    sessionId: sessionA.id,
    role: 'assistant',
    content: 'Working slowly…',
    meta: { usage: RUN_STATS.usage },
    createdAt: now,
    toolCalls: [],
  };
  const runningDetail = {
    ...sessionA,
    title: sessionA.title,
    status: 'running',
    messageCount: 2,
    todos: [],
    messages: [userMessage, assistantMessage],
  };
  const terminalDetail = { ...runningDetail, status: 'idle' };

  // The first detail GET after the abort fails (stop catch path);
  // later GETs run until the test releases the terminal snapshot.
  let abortPosted = false;
  let stopGetFailed = false;
  let releaseTerminal = false;
  await page.route(`**/api/sessions/${sessionA.id}`, (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (abortPosted && !stopGetFailed) {
      stopGetFailed = true;
      return route.fulfill({ status: 500, json: { error: 'stop detail boom' } });
    }
    return route.fulfill({
      status: 200,
      json: { session: releaseTerminal ? terminalDetail : runningDetail },
    });
  });
  await page.route(`**/api/sessions/${sessionA.id}/messages`, (route: Route) =>
    route.fulfill({ status: 200, json: { ok: true, queued: true } }),
  );
  await page.route(`**/api/sessions/${sessionA.id}/abort`, (route: Route) => {
    abortPosted = true;
    return route.fulfill({ status: 200, json: { ok: true } });
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${sessionA.title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(sessionA.title);
  await expect(page.getByText('Working slowly…')).toBeVisible({ timeout: 15_000 });

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('steer before catch');
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await composer.press('Enter');
  await expect(page.getByText('steer before catch').first()).toBeVisible({ timeout: 15_000 });
  const steerAt = Date.now();
  await expect.poll(() => Date.now() - steerAt, { timeout: 15_000 }).toBeGreaterThanOrEqual(3000);

  // Stop: its detail fetch fails into the catch, which restarts the
  // visible poller. Switching away then clears that poller; only the
  // catch's activation keeps the standalone watcher settling promptly.
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect.poll(() => stopGetFailed).toBe(true);
  await page.waitForTimeout(1000);
  await page.locator(`button:has-text("${sessionB.title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(sessionB.title);
  await page.waitForTimeout(1000);
  releaseTerminal = true;

  await page.locator(`button:has-text("${sessionA.title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(sessionA.title);
  await expect(composer).toHaveValue('steer before catch', { timeout: 10_000 });
});
