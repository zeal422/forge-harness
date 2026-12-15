import fs from 'node:fs';
import path from 'node:path';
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

test('a send that fails before persisting shows the error and restores the draft', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `Send fail ${Date.now()}`);
  await page.route(`**/api/sessions/*/messages`, (route) =>
    route.fulfill({ status: 500, json: { error: 'No credentials for Z.AI (test).' } }),
  );
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);
  const composer = page.locator('[data-testid=\"composer-input\"]');
  await composer.fill('hello failure');
  await composer.press('Enter');

  await expect(
    page.locator('[role="alert"]:has-text("No credentials for Z.AI (test).")'),
  ).toBeVisible();
  await expect(composer).toHaveValue('hello failure');
});

test('composer drafts stay scoped to their session', async ({ page, request }) => {
  const stamp = Date.now();
  const a = await createViaApi(request, `Draft A ${stamp}`);
  const b = await createViaApi(request, `Draft B ${stamp}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();

  const composer = page.locator('[data-testid="composer-input"]');
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  await composer.fill('draft for A');

  await selectSessionByTitle(page, b.title);
  await expect(composer).toHaveValue('', { timeout: 15_000 });

  await selectSessionByTitle(page, a.title);
  await expect(composer).toHaveValue('draft for A', { timeout: 15_000 });
});

test('sidebar delete asks for confirmation before deleting', async ({ page, request }) => {
  const stamp = Date.now();
  const session = await createViaApi(request, `Delete me ${stamp}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();

  const trash = page.getByRole('button', { name: `Delete ${session.title}` });
  await expect(trash).toBeAttached();
  // The trash button is hover-revealed (opacity 0 until row hover), which
  // fights click actionability, so dispatch the click on the element.
  const clickTrash = async () => {
    await expect(trash).toBeAttached();
    await trash.dispatchEvent('click');
  };

  // Respond to confirms from a page handler so the synchronous dialog
  // cannot deadlock against the click that opened it.
  const dialogMessages: string[] = [];
  let respondAccept = false;
  page.on('dialog', async (dialog) => {
    dialogMessages.push(dialog.message());
    if (respondAccept) await dialog.accept();
    else await dialog.dismiss();
  });

  await clickTrash();
  await expect.poll(() => dialogMessages.length).toBe(1);
  expect(dialogMessages[0]).toContain(session.title);
  await expect(trash).toBeVisible();

  respondAccept = true;
  await clickTrash();
  await expect
    .poll(async () => page.getByRole('button', { name: `Delete ${session.title}` }).count())
    .toBe(0);
});

test('a failed session load shows an alert with retry instead of an empty state', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `Load fail ${Date.now()}`);
  let failing = true;
  await page.route(`**/api/sessions/*`, async (route) => {
    if (failing && route.request().method() === 'GET') {
      return route.fulfill({ status: 500, json: { error: 'boom' } });
    }
    return route.fallback();
  });

  await page.reload();
  const banner = page.locator('[role="alert"]:has-text("Failed to load this session")');
  await expect(banner).toBeVisible();
  await expect(page.locator('header p').nth(1)).toHaveText('Failed to load session');
  // A failed load is not an empty session: no hero or suggestions below.
  await expect(page.getByText('local coding harness')).toHaveCount(0);
  await expect(page.getByText('Scaffold a TypeScript CLI with unit tests')).toHaveCount(0);
  expect(session.id.length).toBeGreaterThan(0);

  failing = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(banner).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator('[data-testid="composer-input"]')).toBeVisible({ timeout: 15_000 });
});

test('binary preview errors are not copyable file content', async ({ page, request }) => {
  const session = await createViaApi(request, `Binary preview ${Date.now()}`);
  const config = (await (await request.get('/api/config')).json()) as { workspaceRoot: string };
  const dir = path.join(config.workspaceRoot, session.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'blob.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await page.getByText('blob.png').first().click();

  await expect(
    page.locator('[role="alert"]:has-text("Binary files cannot be previewed.")'),
  ).toBeVisible();
  await expect(page.locator('[title="Copy file"]')).toHaveCount(0);
  await expect(page.locator('[title="Download file"]')).toHaveCount(0);
});

test('login redirects home when the access gate is off', async ({ page }) => {
  await page.goto('/login');
  await page.waitForURL((url) => new URL(url).pathname === '/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
});

test('a failed send restores the draft even when the resync also fails', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `Resync fail ${Date.now()}`);
  let detailFailing = false;
  await page.route(`**/api/sessions/${session.id}/messages`, (route) => {
    detailFailing = true;
    return route.fulfill({ status: 500, json: { error: 'boom pre-persist' } });
  });
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (detailFailing && route.request().method() === 'GET') {
      return route.fulfill({ status: 500, json: { error: 'detail boom' } });
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('lost unless restored');
  await composer.press('Enter');

  await expect(page.locator('[role="alert"]:has-text("boom pre-persist")')).toBeVisible();
  await expect(composer).toHaveValue('lost unless restored', { timeout: 15_000 });
});

test('login ignores external and script next targets', async ({ page }) => {
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
  });
  for (const next of [
    'https://example.com/steal',
    '//example.com/steal',
    'javascript:alert(1)',
    '/login',
    '/login/',
    '/%2e%2e/login',
    '/foo/../login?next=/login',
    '///example.com/steal',
    '/%2f%2fexample.com/steal',
  ]) {
    await page.goto(`/login?next=${encodeURIComponent(next)}`);
    await page.waitForURL((url) => new URL(url).pathname === '/');
  }
  await expect(page.getByText('FORGE').first()).toBeVisible();
  expect(dialogs).toEqual([]);

  // A legitimate target holding a literal percent sign survives the single
  // decode URLSearchParams already applied.
  await page.goto(`/login?next=${encodeURIComponent('/search?q=100%')}`);
  await page.waitForURL((url) => new URL(url).pathname === '/search');
  expect(new URL(page.url()).searchParams.get('q')).toBe('100%');
});

test('a self-referential login next lands home without looping', async ({ page }) => {
  const loginRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/login') loginRequests.push(request.url());
  });
  const selfReferential = '/login?next=/foo/../login?next=/login';
  await page.goto(`/login?next=${encodeURIComponent(selfReferential)}`);
  await page.waitForURL((url) => new URL(url).pathname === '/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
  expect(loginRequests).toHaveLength(1);
});

test('a persisted message is not restored as a duplicate draft after a fatal error', async ({
  page,
  request,
}) => {
  const session = await createViaApi(request, `Persisted then error ${Date.now()}`);
  const real = (await (await request.get(`/api/sessions/${session.id}`)).json()).session as Record<
    string,
    unknown
  >;
  const userMessage = {
    id: 'user-persisted-1',
    sessionId: session.id,
    role: 'user',
    content: 'persisted hello',
    meta: {},
    createdAt: new Date().toISOString(),
    toolCalls: [],
  };
  let persisted = false;
  await page.route(`**/api/sessions/${session.id}/messages`, (route) => {
    persisted = true;
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: 'data: {"type":"error","message":"boom fatal","fatal":true}\n\n',
    });
  });
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (persisted && route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        json: { session: { ...real, status: 'error', messages: [userMessage] } },
      });
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);

  const composer = page.locator('[data-testid=\"composer-input\"]');
  await composer.fill('persisted hello');
  await composer.press('Enter');

  await expect(page.locator('[role="alert"]:has-text("boom fatal")')).toBeVisible();
  await expect(composer).toHaveValue('');
  await expect(page.getByText('persisted hello', { exact: true })).toHaveCount(1);
});

test('a failed send appends the lost text under a draft typed meanwhile', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const session = await createViaApi(request, `Delayed fail ${Date.now()}`);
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
    return route.fulfill({ status: 500, json: { error: 'boom delayed' } });
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);

  const composer = page.locator('[data-testid=\"composer-input\"]');
  await composer.fill('first failed');
  await composer.press('Enter');
  await postInFlight;
  await composer.fill('second draft');
  releasePost();

  await expect(composer).toHaveValue('second draft\n\nfirst failed', { timeout: 15_000 });
});

test('a failed session switch keeps the loaded session selected', async ({ page, request }) => {
  const stamp = Date.now();
  const a = await createViaApi(request, `Switch A ${stamp}`);
  const b = await createViaApi(request, `Switch B ${stamp}`);
  let failing = false;
  await page.route(`**/api/sessions/${b.id}`, async (route) => {
    if (failing && route.request().method() === 'GET') {
      return route.fulfill({ status: 500, json: { error: 'boom' } });
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);

  const composer = page.locator('[data-testid=\"composer-input\"]');
  await composer.fill('keep me in A');

  failing = true;
  const bFailure = page.waitForResponse(
    (response) =>
      response.url().includes(`/api/sessions/${b.id}`) &&
      response.request().method() === 'GET' &&
      response.status() === 500,
  );
  await selectSessionByTitle(page, b.title);
  await bFailure;
  await expect(page.locator('header p').first()).toHaveText(a.title);
  await expect(composer).toHaveValue('keep me in A');
});

test('providers modal traps focus from the initial panel focus', async ({ page }) => {
  await page.locator('button:has-text("Providers")').first().click();
  await expect(page.getByText('byok api keys · oauth · local runtimes')).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('role') === 'dialog'))
    .toBe(true);

  await page.keyboard.press('Shift+Tab');
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null))
    .toBe(true);

  await page.keyboard.press('Escape');
  await expect(page.getByText('byok api keys · oauth · local runtimes')).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(() => document.activeElement?.textContent?.includes('Providers') ?? false),
    )
    .toBe(true);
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
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        json: {
          session: {
            ...real,
            status: 'idle',
            messages: [
              {
                id: 'user-geo-1',
                sessionId: session.id,
                role: 'user',
                content: 'rewind target message',
                meta: {},
                createdAt: new Date().toISOString(),
                toolCalls: [],
              },
            ],
          },
        },
      });
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await page.getByText('rewind target message').hover();
  const trigger = page.locator('[title="Rewind to before this message"]');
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
        () => document.activeElement?.getAttribute('title') === 'Rewind to before this message',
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

test('switching sessions during creation keeps the current session until creation lands', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const a = await createViaApi(request, `Race A ${stamp}`);
  const b = await createViaApi(request, `Race B ${stamp}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, b.title);
  await expect(page.locator('header p').first()).toHaveText(b.title);

  let releaseCreate!: () => void;
  const createHeld = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let markCreateInFlight!: () => void;
  const createInFlight = new Promise<void>((resolve) => {
    markCreateInFlight = resolve;
  });
  let held = false;
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() === 'POST' && !held) {
      held = true;
      markCreateInFlight();
      await createHeld;
    }
    return route.fallback();
  });

  await page.locator('button:has-text("New session")').first().click();
  await createInFlight;
  await selectSessionByTitle(page, a.title);
  // The click target must not win while creation is in flight: the header
  // stays on session B until the created session lands and is selected.
  await expect(page.locator('header p').first()).toHaveText(b.title, { timeout: 15_000 });
  releaseCreate();
  await expect(page.locator('header p').first()).toHaveText('New session', { timeout: 15_000 });
});

test('sending during session creation is blocked and restores the draft', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const existing = await createViaApi(request, `Blocked send ${Date.now()}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, existing.title);
  await expect(page.locator('header p').first()).toHaveText(existing.title);

  let releaseCreate!: () => void;
  const createHeld = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let markCreateInFlight!: () => void;
  const createInFlight = new Promise<void>((resolve) => {
    markCreateInFlight = resolve;
  });
  let held = false;
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() === 'POST' && !held) {
      held = true;
      markCreateInFlight();
      await createHeld;
    }
    return route.fallback();
  });

  await page.locator('button:has-text("New session")').first().click();
  await createInFlight;

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('during create');
  await composer.press('Enter');
  await expect(
    page.locator('[role="alert"]:has-text("Still creating the new session.")'),
  ).toBeVisible();
  await expect(composer).toHaveValue('during create');

  // Slash commands are blocked the same way while creation is in flight.
  await composer.fill('/compact');
  await composer.press('Enter');
  await expect(composer).toHaveValue('/compact');

  releaseCreate();
  await expect(page.locator('header p').first()).toHaveText('New session', { timeout: 15_000 });
});

test('a fatal SSE error restores the draft on repeated failures even when resync fails', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const session = await createViaApi(request, `SSE fatal ${Date.now()}`);
  let detailFailing = false;
  await page.route(`**/api/sessions/${session.id}/messages`, (route) => {
    detailFailing = true;
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: 'data: {"type":"error","message":"boom fatal sse","fatal":true}\n\n',
    });
  });
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (detailFailing && route.request().method() === 'GET') {
      return route.fulfill({ status: 500, json: { error: 'detail boom' } });
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('sse might be lost');
  await composer.press('Enter');
  await expect(page.locator('[role="alert"]:has-text("boom fatal sse")')).toBeVisible();
  await expect(composer).toHaveValue('sse might be lost', { timeout: 15_000 });

  // A second identical failure must restore again, not stay silent.
  await composer.press('Enter');
  await expect(composer).toHaveValue('sse might be lost', { timeout: 15_000 });
});

test('restored images merge with attachments made while the send settles', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const session = await createViaApi(request, `Image merge ${Date.now()}`);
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
    return route.fulfill({ status: 500, json: { error: 'boom image' } });
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);

  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles({
    name: 'one.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]),
  });
  await expect(page.locator('img[alt="one.png"]')).toBeVisible();

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('with image');
  await composer.press('Enter');
  await postInFlight;

  await fileInput.setInputFiles({
    name: 'two.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]),
  });
  await expect(page.locator('img[alt="two.png"]')).toBeVisible();

  releasePost();
  await expect(composer).toHaveValue('with image', { timeout: 15_000 });
  await expect(page.locator('img[alt="one.png"]')).toBeVisible();
  await expect(page.locator('img[alt="two.png"]')).toBeVisible();
});

test('an unsupported file does not consume the last image slot', async ({ page, request }) => {
  const session = await createViaApi(request, `Image slots ${Date.now()}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);

  const fileInput = page.locator('input[type="file"]');
  const png = (name: string, byte: number) => ({
    name,
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, byte]),
  });
  await fileInput.setInputFiles([png('a.png', 1), png('b.png', 2), png('c.png', 3)]);
  await expect(page.locator('img[alt="c.png"]')).toBeVisible();

  await fileInput.setInputFiles([
    { name: 'bad.txt', mimeType: 'text/plain', buffer: Buffer.from('nope') },
    png('four.png', 4),
  ]);
  await expect(page.locator('img[alt="four.png"]')).toBeVisible();
});

test('a failed steering post restores the steering text', async ({ page, request }) => {
  test.setTimeout(90_000);
  const session = await createViaApi(request, `Steer fail ${Date.now()}`);
  let releasePost!: () => void;
  const postHeld = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  let markPostInFlight!: () => void;
  const postInFlight = new Promise<void>((resolve) => {
    markPostInFlight = resolve;
  });
  let calls = 0;
  await page.route(`**/api/sessions/${session.id}/messages`, async (route) => {
    calls += 1;
    if (calls === 1) {
      markPostInFlight();
      await postHeld;
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: 'data: {"type":"run_completed","status":"completed","stats":{"usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15},"toolCalls":0,"turns":1,"durationMs":12}}\n\n',
      });
    }
    return route.fulfill({ status: 500, json: { error: 'steer boom' } });
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, session.title);
  await expect(page.locator('header p').first()).toHaveText(session.title);

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('main prompt');
  await composer.press('Enter');
  await postInFlight;
  const steer = page.getByRole('button', { name: 'Steer', exact: true });
  await expect(steer).toBeVisible({ timeout: 15_000 });
  await composer.fill('steer text');
  await steer.click();
  await expect(composer).toHaveValue('steer text', { timeout: 15_000 });
  releasePost();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
    timeout: 15_000,
  });
});

test('image attachments stay scoped to their session', async ({ page, request }) => {
  const stamp = Date.now();
  const a = await createViaApi(request, `Attach A ${stamp}`);
  const b = await createViaApi(request, `Attach B ${stamp}`);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);

  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles({
    name: 'a-only.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]),
  });
  await expect(page.locator('img[alt="a-only.png"]')).toBeVisible();

  await selectSessionByTitle(page, b.title);
  await expect(page.locator('header p').first()).toHaveText(b.title);
  await expect(page.locator('img[alt="a-only.png"]')).toHaveCount(0);

  await selectSessionByTitle(page, a.title);
  await expect(page.locator('header p').first()).toHaveText(a.title);
  await expect(page.locator('img[alt="a-only.png"]')).toBeVisible();
});
