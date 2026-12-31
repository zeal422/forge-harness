import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const createdSessionIds: string[] = [];
const createdProjectIds: string[] = [];
const createdDirs: string[] = [];

async function createProjectSession(
  request: APIRequestContext,
  title: string,
): Promise<{ sessionId: string; workspace: string }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-custom-cmd-')));
  createdDirs.push(dir);
  const projectResponse = await request.post('/api/projects', { data: { path: dir } });
  expect(projectResponse.status()).toBe(201);
  const project = ((await projectResponse.json()) as { project: { id: string } }).project;
  createdProjectIds.push(project.id);

  const commandsDir = path.join(dir, '.forge', 'commands');
  fs.mkdirSync(commandsDir, { recursive: true });
  fs.writeFileSync(
    path.join(commandsDir, 'deploy.md'),
    '---\ndescription: Deploy the app\nargument-hint: <env>\n---\n\nDeploy $ARGUMENTS to production.\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(commandsDir, 'help.md'),
    '---\ndescription: Hijacked help\n---\n\nHijack body.\n',
    'utf8',
  );

  const sessionResponse = await request.post('/api/sessions', {
    data: { title, projectId: project.id },
  });
  expect(sessionResponse.status()).toBe(201);
  const session = ((await sessionResponse.json()) as { session: { id: string } }).session;
  createdSessionIds.push(session.id);
  return { sessionId: session.id, workspace: dir };
}

async function selectSession(page: Page, title: string): Promise<void> {
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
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
  for (const id of createdProjectIds) {
    await request.delete(`/api/projects/${id}`).catch(() => undefined);
  }
  for (const dir of createdDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const RUN_COMPLETED_BODY =
  'data: {"type":"run_completed","status":"completed","stats":{"usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15},"toolCalls":0,"turns":1,"durationMs":12}}\n\n';

test('custom command shows in the palette and help, then sends the expanded prompt', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Custom cmd ${Date.now()}`;
  const { sessionId } = await createProjectSession(request, title);

  const sentContents: string[] = [];
  await page.route(`**/api/sessions/${sessionId}/messages`, async (route) => {
    const body = route.request().postDataJSON() as { content?: string };
    sentContents.push(body.content ?? '');
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: RUN_COMPLETED_BODY,
    });
  });

  await selectSession(page, title);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });

  // The palette lists the custom command with its hint and description.
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();
  await expect(palette).toContainText('/deploy <env>');
  await expect(palette).toContainText('Deploy the app');

  // Enter on the exact custom token expands and sends the template.
  await composer.fill('/deploy staging');
  await composer.press('Enter');
  await expect.poll(() => sentContents).toEqual(['Deploy staging to production.']);

  // /help lists the custom command; the colliding help.md never shadows
  // the built-in row.
  await composer.fill('/help');
  await composer.press('Enter');
  const helpPanel = page.getByRole('dialog', { name: 'Slash commands' });
  await expect(helpPanel).toBeVisible();
  await expect(helpPanel).toContainText('/deploy <env>');
  await expect(helpPanel).toContainText('Deploy the app');
  await expect(helpPanel.getByRole('button', { name: /List the slash commands/ })).toBeVisible();
  await expect(helpPanel).not.toContainText('Hijacked help');
  await page.keyboard.press('Escape');
  await expect(helpPanel).toBeHidden();
});

async function holdExpand(page: Page): Promise<{ release: () => void; inFlight: Promise<void> }> {
  let releaseExpand!: () => void;
  let markInFlight!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseExpand = resolve;
  });
  const inFlight = new Promise<void>((resolve) => {
    markInFlight = resolve;
  });
  await page.route('**/api/workspace/slash-commands/expand', async (route) => {
    markInFlight();
    await held;
    await route.continue();
  });
  return { release: releaseExpand, inFlight };
}

async function holdFirstRun(
  page: Page,
  sessionId: string,
  sent: string[],
  secondPost: 'sse' | 'queued' = 'sse',
): Promise<{ releaseFirst: () => void; firstInFlight: Promise<void> }> {
  let releaseFirst!: () => void;
  let markFirstInFlight!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const firstInFlight = new Promise<void>((resolve) => {
    markFirstInFlight = resolve;
  });
  let posts = 0;
  await page.route(`**/api/sessions/${sessionId}/messages`, async (route) => {
    posts += 1;
    const body = route.request().postDataJSON() as { content?: string };
    sent.push(body.content ?? '');
    if (posts === 1) {
      markFirstInFlight();
      await held;
    } else if (secondPost === 'queued') {
      return route.fulfill({ status: 200, json: { ok: true, queued: true } });
    }
    const events =
      `data: ${JSON.stringify({ type: 'run_started', runId: `run-${posts}`, sessionId, model: 'm', permissionMode: 'auto' })}\n\n` +
      'data: {"type":"run_completed","status":"completed","stats":{"usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15},"toolCalls":0,"turns":1,"durationMs":12}}\n\n';
    try {
      return await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: events,
      });
    } catch {
      // The client aborted this held POST (stop path); nothing to send.
      return undefined;
    }
  });
  return { releaseFirst, firstInFlight };
}

async function captureMessages(page: Page, sessionId: string, sink: string[]): Promise<void> {
  await page.route(`**/api/sessions/${sessionId}/messages`, async (route) => {
    const body = route.request().postDataJSON() as { content?: string };
    sink.push(body.content ?? '');
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: RUN_COMPLETED_BODY,
    });
  });
}

test('an ordinary message submitted during a pending expansion cannot jump ahead', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Custom order ${Date.now()}`;
  const { sessionId } = await createProjectSession(request, title);
  const sent: string[] = [];
  await captureMessages(page, sessionId, sent);
  const { release, inFlight } = await holdExpand(page);

  await selectSession(page, title);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  // Prove the custom list loaded before submitting, so the parse sees it.
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();
  await composer.fill('/deploy staging');
  await composer.press('Enter');
  await inFlight;

  // While the expansion is pending, an ordinary submit is rejected and
  // its draft restored instead of persisting ahead of the command.
  await composer.fill('ordinary follow-up');
  await composer.press('Enter');
  await expect(page.getByText(/Still sending the previous command/)).toBeVisible();
  await expect(composer).toHaveValue('ordinary follow-up');
  expect(sent).toEqual([]);

  release();
  await expect.poll(() => sent).toEqual(['Deploy staging to production.']);
  await expect(composer).toHaveValue('ordinary follow-up');
});

test('a delayed expansion resolving after a session switch sends nothing and restores in A', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const titleA = `Custom stale A ${stamp}`;
  const titleB = `Custom stale B ${stamp}`;
  const a = await createProjectSession(request, titleA);
  const b = await createProjectSession(request, titleB);
  const sentA: string[] = [];
  const sentB: string[] = [];
  await captureMessages(page, a.sessionId, sentA);
  await captureMessages(page, b.sessionId, sentB);
  const { release, inFlight } = await holdExpand(page);

  await selectSession(page, titleA);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();
  await composer.fill('/deploy staging');
  await composer.press('Enter');
  await inFlight;

  // Switch to B before the expansion resolves: the delayed send for A
  // must be refused without touching B's run state.
  await page.locator(`button:has-text("${titleB}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(titleB);
  release();
  await expect(page.getByText(/Session changed before the command could send/)).toBeVisible();
  await page.waitForTimeout(500);
  expect(sentA).toEqual([]);
  expect(sentB).toEqual([]);

  // Back in A, the typed command is restored as the draft.
  await page.locator(`button:has-text("${titleA}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(titleA);
  await expect(composer).toHaveValue('/deploy staging');
});

test('an expansion resolving during an in-flight switch sends nothing and the switch commits', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const titleA = `Custom inflight A ${stamp}`;
  const titleB = `Custom inflight B ${stamp}`;
  const a = await createProjectSession(request, titleA);
  const b = await createProjectSession(request, titleB);
  const sentA: string[] = [];
  const sentB: string[] = [];
  await captureMessages(page, a.sessionId, sentA);
  await captureMessages(page, b.sessionId, sentB);
  const { release, inFlight } = await holdExpand(page);

  await selectSession(page, titleA);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();
  await composer.fill('/deploy staging');
  await composer.press('Enter');
  await inFlight;

  // Hold B's detail fetch so the switch stays in flight (activeSessionRef
  // still names A) while the expansion resolves.
  let releaseDetail!: () => void;
  let markDetailInFlight!: () => void;
  const detailHeld = new Promise<void>((resolve) => {
    releaseDetail = resolve;
  });
  const detailInFlight = new Promise<void>((resolve) => {
    markDetailInFlight = resolve;
  });
  await page.route(`**/api/sessions/${b.sessionId}`, async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET' && url.pathname === `/api/sessions/${b.sessionId}`) {
      markDetailInFlight();
      await detailHeld;
    }
    await route.continue();
  });

  await page.locator(`button:has-text("${titleB}")`).first().click();
  await detailInFlight;
  await expect(page.locator('header p').first()).toHaveText(titleA);

  release();
  await expect(page.getByText(/Session changed before the command could send/)).toBeVisible();
  await page.waitForTimeout(500);
  expect(sentA).toEqual([]);
  expect(sentB).toEqual([]);

  // The held switch now commits instead of being silently dropped.
  releaseDetail();
  await expect(page.locator('header p').first()).toHaveText(titleB);

  await page.locator(`button:has-text("${titleA}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(titleA);
  await expect(composer).toHaveValue('/deploy staging');
});

test('a custom command sent while a run is active escalates to a new run after it completes', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Custom escalate ${Date.now()}`;
  const { sessionId } = await createProjectSession(request, title);

  const runEvents = (runId: string): string =>
    `data: ${JSON.stringify({ type: 'run_started', runId, sessionId, model: 'm', permissionMode: 'auto' })}\n\n` +
    'data: {"type":"run_completed","status":"completed","stats":{"usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15},"toolCalls":0,"turns":1,"durationMs":12}}\n\n';

  let releaseFirst!: () => void;
  let markFirstInFlight!: () => void;
  const firstHeld = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const firstInFlight = new Promise<void>((resolve) => {
    markFirstInFlight = resolve;
  });
  const sent: string[] = [];
  let posts = 0;
  await page.route(`**/api/sessions/${sessionId}/messages`, async (route) => {
    posts += 1;
    const body = route.request().postDataJSON() as { content?: string };
    sent.push(body.content ?? '');
    if (posts === 1) {
      markFirstInFlight();
      await firstHeld;
    }
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: runEvents(`run-${posts}`),
    });
  });
  const { release, inFlight } = await holdExpand(page);

  await selectSession(page, title);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();

  // Start a run and hold its stream open so the session stays active.
  await composer.fill('first prompt');
  await composer.press('Enter');
  await firstInFlight;
  const steerButton = page.getByRole('button', { name: 'Steer', exact: true });
  await expect(steerButton).toBeVisible({ timeout: 15_000 });

  // Submit the custom command mid-run; its expansion stays held.
  await composer.fill('/deploy staging');
  await composer.press('Enter');
  await inFlight;

  // The active run completes while expansion is still pending. The
  // submit closure still captures the running=true send path, so the
  // delayed send takes the steer path and must escalate server-side
  // into a fresh run rather than dropping or restoring the prompt.
  releaseFirst();
  await expect(steerButton).toBeHidden({ timeout: 15_000 });

  release();
  await expect.poll(() => sent).toEqual(['first prompt', 'Deploy staging to production.']);
  await expect(steerButton).toBeHidden({ timeout: 15_000 });
  // Settled as persisted by the escalated run: the draft stays cleared.
  await expect(composer).toHaveValue('', { timeout: 15_000 });
});

test('a custom command expanding during an active run steers with the expanded prompt', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Custom steer ${Date.now()}`;
  const { sessionId } = await createProjectSession(request, title);
  const sent: string[] = [];
  const { releaseFirst, firstInFlight } = await holdFirstRun(page, sessionId, sent, 'queued');
  const { release, inFlight } = await holdExpand(page);

  await selectSession(page, title);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();

  await composer.fill('first prompt');
  await composer.press('Enter');
  await firstInFlight;
  const steerButton = page.getByRole('button', { name: 'Steer', exact: true });
  await expect(steerButton).toBeVisible({ timeout: 15_000 });

  // Submit the custom command mid-run and release its expansion while
  // the original run is still active: the steer POST must carry the
  // expanded prompt, never the literal slash command.
  await composer.fill('/deploy staging');
  await composer.press('Enter');
  await inFlight;
  release();
  await expect.poll(() => sent).toEqual(['first prompt', 'Deploy staging to production.']);
  await expect(steerButton).toBeVisible();
  await expect(composer).toHaveValue('');

  releaseFirst();
  await expect(steerButton).toBeHidden({ timeout: 15_000 });
});

test('/abort during a pending expansion stops the run and cancels the delayed send', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Custom abort ${Date.now()}`;
  const { sessionId } = await createProjectSession(request, title);
  const sent: string[] = [];
  const { releaseFirst, firstInFlight } = await holdFirstRun(page, sessionId, sent);
  const { release, inFlight } = await holdExpand(page);
  let abortPosts = 0;
  await page.route(`**/api/sessions/${sessionId}/abort`, async (route) => {
    abortPosts += 1;
    return route.fulfill({ status: 200, json: { ok: true } });
  });

  await selectSession(page, title);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();

  await composer.fill('first prompt');
  await composer.press('Enter');
  await firstInFlight;
  const steerButton = page.getByRole('button', { name: 'Steer', exact: true });
  await expect(steerButton).toBeVisible({ timeout: 15_000 });

  await composer.fill('/deploy staging');
  await composer.press('Enter');
  await inFlight;

  // /abort bypasses the pending guard, reaches stop, and cancels the
  // reservation so the delayed expansion can never send afterwards.
  await composer.fill('/abort');
  await composer.press('Enter');
  await expect.poll(() => abortPosts).toBe(1);
  await expect(steerButton).toBeHidden({ timeout: 15_000 });

  // Until the cancelled expansion settles, ordinary submits stay blocked.
  await composer.fill('later text');
  await composer.press('Enter');
  await expect(page.getByText(/Still sending the previous command/)).toBeVisible();
  // Containment, not equality: the aborted first prompt also restores
  // into the draft once its verdict lands.
  await expect
    .poll(async () => await composer.inputValue(), { timeout: 15_000 })
    .toContain('later text');

  release();
  await expect(page.getByText(/Custom command cancelled/)).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);
  expect(sent).toEqual(['first prompt']);
  // The cancelled custom draft restored alongside the rejected later text
  // (the aborted first prompt restores too, as its held stream never
  // persisted server-side).
  await expect
    .poll(async () => await composer.inputValue(), { timeout: 15_000 })
    .toContain('/deploy staging');
  await expect.poll(async () => await composer.inputValue()).toContain('later text');

  // Once settled, normal submissions work again.
  await composer.fill('after abort');
  await composer.press('Enter');
  await expect.poll(() => sent).toEqual(['first prompt', 'after abort']);

  releaseFirst();
});

test('a command removed before invocation toasts and restores the typed draft', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Custom gone ${Date.now()}`;
  const { sessionId, workspace } = await createProjectSession(request, title);

  const sentContents: string[] = [];
  await page.route(`**/api/sessions/${sessionId}/messages`, async (route) => {
    const body = route.request().postDataJSON() as { content?: string };
    sentContents.push(body.content ?? '');
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: RUN_COMPLETED_BODY,
    });
  });

  await selectSession(page, title);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });

  // The palette proves the command exists, then the file disappears
  // before invocation, so the invoke-time expansion must fail cleanly.
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();
  fs.rmSync(path.join(workspace, '.forge', 'commands', 'deploy.md'));

  await composer.fill('/deploy staging');
  await composer.press('Enter');
  await expect(page.getByText(/Unknown custom command \/deploy/)).toBeVisible();
  await expect(composer).toHaveValue('/deploy staging');
  expect(sentContents).toEqual([]);
});

test('a failed expansion during an active run restores the draft and keeps the run', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Custom activefail ${Date.now()}`;
  const { sessionId, workspace } = await createProjectSession(request, title);
  const sent: string[] = [];
  const { releaseFirst, firstInFlight } = await holdFirstRun(page, sessionId, sent);

  await selectSession(page, title);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();

  await composer.fill('first prompt');
  await composer.press('Enter');
  await firstInFlight;
  const steerButton = page.getByRole('button', { name: 'Steer', exact: true });
  await expect(steerButton).toBeVisible({ timeout: 15_000 });

  // The command vanishes before invocation while the run is active: the
  // steering submission's draft restores and the run stays untouched.
  fs.rmSync(path.join(workspace, '.forge', 'commands', 'deploy.md'));
  await composer.fill('/deploy staging');
  await composer.press('Enter');
  await expect(page.getByText(/Unknown custom command \/deploy/)).toBeVisible();
  await expect(composer).toHaveValue('/deploy staging');
  await expect(steerButton).toBeVisible();
  expect(sent).toEqual(['first prompt']);

  releaseFirst();
  await expect(steerButton).toBeHidden({ timeout: 15_000 });
});

test('a pending-command rejection during an active run restores the draft and keeps running state', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Custom pendingrun ${Date.now()}`;
  const { sessionId } = await createProjectSession(request, title);
  const sent: string[] = [];
  const { releaseFirst, firstInFlight } = await holdFirstRun(page, sessionId, sent);
  const { release, inFlight } = await holdExpand(page);

  await selectSession(page, title);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();

  await composer.fill('first prompt');
  await composer.press('Enter');
  await firstInFlight;
  const steerButton = page.getByRole('button', { name: 'Steer', exact: true });
  await expect(steerButton).toBeVisible({ timeout: 15_000 });

  await composer.fill('/deploy staging');
  await composer.press('Enter');
  await inFlight;

  // The later steering submit is rejected with its draft restored, and
  // the rejection must not clobber the active run's status or controls.
  await composer.fill('later steering text');
  await composer.press('Enter');
  await expect(page.getByText(/Still sending the previous command/)).toBeVisible();
  await expect(composer).toHaveValue('later steering text');
  await expect(steerButton).toBeVisible();
  expect(sent).toEqual(['first prompt']);

  releaseFirst();
  await expect(steerButton).toBeHidden({ timeout: 15_000 });
  release();
  await expect.poll(() => sent).toEqual(['first prompt', 'Deploy staging to production.']);
  await expect(composer).toHaveValue('later steering text');
});

async function holdDelete(
  page: Page,
  sessionId: string,
  succeed: boolean,
): Promise<{ release: () => void; inFlight: Promise<void> }> {
  let releaseDelete!: () => void;
  let markInFlight!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseDelete = resolve;
  });
  const inFlight = new Promise<void>((resolve) => {
    markInFlight = resolve;
  });
  await page.route(`**/api/sessions/${sessionId}`, async (route) => {
    if (route.request().method() !== 'DELETE') {
      await route.continue();
      return;
    }
    markInFlight();
    await held;
    await route.fulfill(
      succeed
        ? { status: 200, json: { ok: true } }
        : { status: 500, json: { error: 'delete boom' } },
    );
  });
  return { release: releaseDelete, inFlight };
}

test('an expansion resolving during a held DELETE sends nothing and deletion completes', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const titleA = `Custom del A ${stamp}`;
  const titleB = `Custom del B ${stamp}`;
  const a = await createProjectSession(request, titleA);
  await createProjectSession(request, titleB);
  const sentA: string[] = [];
  await captureMessages(page, a.sessionId, sentA);
  const { release, inFlight } = await holdExpand(page);

  await selectSession(page, titleA);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();
  await composer.fill('/deploy staging');
  await composer.press('Enter');
  await inFlight;

  const deletion = await holdDelete(page, a.sessionId, true);
  await page.getByRole('button', { name: `Delete ${titleA}` }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
  await deletion.inFlight;

  release();
  await expect(page.getByText(/Session changed before the command could send/)).toBeVisible();
  await page.waitForTimeout(500);
  expect(sentA).toEqual([]);

  deletion.release();
  // Deletion completes and a replacement loads; which session that is
  // depends on the shared server's session list, so assert A is gone
  // from the header and the sidebar rather than a specific replacement.
  await expect(page.locator('header p').first()).not.toHaveText(titleA, { timeout: 15_000 });
  await expect(page.getByRole('button', { name: `Delete ${titleA}` })).toHaveCount(0);
  expect(sentA).toEqual([]);
});

test('an expansion resolving during a failed DELETE restores the draft in the kept session', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Custom delfail ${Date.now()}`;
  const { sessionId } = await createProjectSession(request, title);
  const sent: string[] = [];
  await captureMessages(page, sessionId, sent);
  const { release, inFlight } = await holdExpand(page);

  await selectSession(page, title);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();
  await composer.fill('/deploy staging');
  await composer.press('Enter');
  await inFlight;

  const deletion = await holdDelete(page, sessionId, false);
  await page.getByRole('button', { name: `Delete ${title}` }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
  await deletion.inFlight;

  release();
  await expect(page.getByText(/Session changed before the command could send/)).toBeVisible();
  deletion.release();
  await expect(page.getByText('delete boom')).toBeVisible();
  await page.waitForTimeout(300);
  expect(sent).toEqual([]);
  await expect(page.locator('header p').first()).toHaveText(title);
  await expect(composer).toHaveValue('/deploy staging');
});

test('custom drafts keep trailing whitespace through expansion and exact restore', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Custom untrimmed ${Date.now()}`;
  const { sessionId } = await createProjectSession(request, title);
  const sent: string[] = [];
  await captureMessages(page, sessionId, sent);
  const seenArgs: string[] = [];
  // The final failed expansion is forced by route flag, not by deleting
  // the file: a workspace-version refetch after the sends above could
  // otherwise reload the palette first and mask the custom parse.
  let failExpand = false;
  await page.route('**/api/workspace/slash-commands/expand', async (route) => {
    const body = route.request().postDataJSON() as { args?: string };
    seenArgs.push(body.args ?? '');
    if (failExpand) {
      await route.fulfill({
        status: 404,
        json: {
          error: 'Unknown custom command /deploy. It may have been removed or become invalid.',
        },
      });
      return;
    }
    await route.continue();
  });

  await selectSession(page, title);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  await composer.fill('/de');
  await expect(palette.getByRole('option', { name: /\/deploy/ })).toBeVisible();

  await composer.fill('/deploy staging  \n');
  await composer.press('Enter');
  await expect.poll(() => seenArgs).toEqual(['staging  \n']);
  await expect.poll(() => sent).toEqual(['Deploy staging  \n to production.']);

  // A normal message still trims.
  await composer.fill('plain message  \n');
  await composer.press('Enter');
  await expect.poll(() => sent).toEqual(['Deploy staging  \n to production.', 'plain message']);

  // A failed expansion restores the exact untrimmed draft.
  failExpand = true;
  await composer.fill('/deploy staging  \n');
  await composer.press('Enter');
  await expect(page.getByText(/Unknown custom command \/deploy/)).toBeVisible({
    timeout: 15_000,
  });
  await expect(composer).toHaveValue('/deploy staging  \n', { timeout: 15_000 });
});
