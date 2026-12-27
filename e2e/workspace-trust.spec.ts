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
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-trust-')));
  createdDirs.push(dir);
  const projectResponse = await request.post('/api/projects', { data: { path: dir } });
  expect(projectResponse.status()).toBe(201);
  const project = ((await projectResponse.json()) as { project: { id: string } }).project;
  createdProjectIds.push(project.id);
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

test('workspace panel trust toggle persists through the trust API', async ({ page, request }) => {
  test.setTimeout(90_000);
  const title = `Workspace trust ${Date.now()}`;
  const { sessionId } = await createProjectSession(request, title);

  const before = (await (await request.get(`/api/workspace?sessionId=${sessionId}`)).json()) as {
    trusted: boolean;
  };
  expect(before.trusted).toBe(false);

  await selectSession(page, title);
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByText('workspace files')).toBeVisible();

  const toggle = page.getByRole('button', { name: /^(Trusted|Untrusted)$/ });
  await expect(toggle).toHaveText('Untrusted');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  const titleAttr = await toggle.getAttribute('title');
  expect(titleAttr).toContain('captured when a run starts');
  expect(titleAttr).toContain('apply to new runs');

  await toggle.click();
  await expect(toggle).toHaveText('Trusted');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');

  // The toggle flips optimistically; poll until the POST has persisted.
  await expect
    .poll(async () => {
      const body = (await (
        await request.get(`/api/workspace/trust?sessionId=${sessionId}`)
      ).json()) as { trusted: boolean };
      return body.trusted;
    })
    .toBe(true);
  const wsAfter = (await (await request.get(`/api/workspace?sessionId=${sessionId}`)).json()) as {
    trusted: boolean;
  };
  expect(wsAfter.trusted).toBe(true);

  await toggle.click();
  await expect(toggle).toHaveText('Untrusted');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect
    .poll(async () => {
      const body = (await (
        await request.get(`/api/workspace/trust?sessionId=${sessionId}`)
      ).json()) as { trusted: boolean };
      return body.trusted;
    })
    .toBe(false);
});

function gatedWorkspaceRoute(
  page: Page,
  sessionId: string,
  body: Record<string, unknown>,
): { release: () => void; intercepted: Promise<void> } {
  let release!: () => void;
  let markIntercepted!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const intercepted = new Promise<void>((resolve) => {
    markIntercepted = resolve;
  });
  void page.route(new RegExp(`/api/workspace\\?sessionId=${sessionId}$`), async (route) => {
    markIntercepted();
    await gate;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });
  return { release, intercepted };
}

/**
 * Records trust-toggle label changes, but only while the active session
 * header matches the target title, so labels from the previous session
 * before a switch never count. Install after any page reload.
 */
async function installTrustLabelObserver(page: Page, title: string): Promise<void> {
  await page.evaluate((targetTitle) => {
    const win = window as unknown as { __trustLabels?: string[] };
    win.__trustLabels = [];
    const record = () => {
      const header = document.querySelector('header p')?.textContent;
      if (header !== targetTitle) return;
      const button = [...document.querySelectorAll('button')].find((candidate) =>
        /^(Trust|Trusted|Untrusted)$/.test(candidate.textContent?.trim() ?? ''),
      );
      const label = button ? button.textContent!.trim() : 'absent';
      const labels = win.__trustLabels!;
      if (labels[labels.length - 1] !== label) labels.push(label);
    };
    new MutationObserver(record).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    record();
  }, title);
}

async function recordedTrustLabels(page: Page): Promise<string[]> {
  return page.evaluate(
    () => (window as unknown as { __trustLabels?: string[] }).__trustLabels ?? [],
  );
}

function workspaceBody(workspace: string, trusted: boolean): Record<string, unknown> {
  return {
    tree: { name: 'workspace', path: '.', type: 'directory', size: null, children: [] },
    workspace,
    trusted,
    instructionsFile: null,
    instructions: { global: null, root: null, nested: [], rules: [] },
  };
}

test('no trust value renders until the session trust loads', async ({ page, request }) => {
  test.setTimeout(90_000);
  const title = `Trust delayed load ${Date.now()}`;
  const { sessionId, workspace } = await createProjectSession(request, title);
  const gate = gatedWorkspaceRoute(page, sessionId, workspaceBody(workspace, false));

  await selectSession(page, title);
  await installTrustLabelObserver(page, title);
  await page.getByRole('button', { name: 'Files', exact: true }).click();

  // While the workspace read is gated, the panel shows its loading state
  // and no trust value at all (the header renders only after a load).
  const toggle = page.getByRole('button', { name: /^(Trust|Trusted|Untrusted)$/ });
  await gate.intercepted;
  await expect.poll(async () => toggle.count()).toBe(0);
  await expect(page.getByText('workspace files')).toHaveCount(0);
  const labelsBeforeRelease = await recordedTrustLabels(page);
  expect(labelsBeforeRelease).not.toContain('Trusted');
  expect(labelsBeforeRelease).not.toContain('Untrusted');

  gate.release();
  await expect(toggle).toHaveText('Untrusted');
  await expect(toggle).toBeEnabled();
  // The delayed payload was display-only; the stored decision is untouched.
  const stored = (await (
    await request.get(`/api/workspace/trust?sessionId=${sessionId}`)
  ).json()) as { trusted: boolean };
  expect(stored.trusted).toBe(false);
});

test('switching from an untrusted session to a trusted one never shows the old value', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const titleA = `Trust switch A ${stamp}`;
  const titleB = `Trust switch B ${stamp}`;
  const a = await createProjectSession(request, titleA);
  const b = await createProjectSession(request, titleB);
  const aTrust = (await (
    await request.get(`/api/workspace/trust?sessionId=${a.sessionId}`)
  ).json()) as { workspace: string };
  const untrust = await request.post('/api/workspace/trust', {
    data: { sessionId: a.sessionId, trusted: false, workspace: aTrust.workspace },
  });
  expect(untrust.status()).toBe(200);

  await selectSession(page, titleA);
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByText('workspace files')).toBeVisible();
  const toggle = page.getByRole('button', { name: /^(Trust|Trusted|Untrusted)$/ });
  await expect(toggle).toHaveText('Untrusted');

  const gateB = gatedWorkspaceRoute(page, b.sessionId, workspaceBody(b.workspace, true));
  await installTrustLabelObserver(page, titleB);
  await page.locator(`button:has-text("${titleB}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(titleB);

  // While B's trust is still loading, neither A's Untrusted nor B's
  // Trusted may have rendered for B: only absent or the neutral label.
  await gateB.intercepted;
  await expect
    .poll(async () => {
      const count = await toggle.count();
      if (count === 0) return 'absent';
      return ((await toggle.first().textContent()) ?? '').trim();
    })
    .not.toBe('Untrusted');
  const labelsBeforeRelease = await recordedTrustLabels(page);
  expect(labelsBeforeRelease).not.toContain('Untrusted');
  expect(labelsBeforeRelease).not.toContain('Trusted');

  gateB.release();
  await expect(toggle).toHaveText('Trusted');
  await expect(toggle).toBeEnabled();
});

test('a committed trust POST whose response aborts revalidates instead of rolling back', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Trust abort revalidate ${Date.now()}`;
  const { sessionId } = await createProjectSession(request, title);

  // Let the POST reach the server (committing the change) but abort the
  // response so the client fetch rejects.
  await page.route(/\/api\/workspace\/trust(\?.*)?$/, async (route) => {
    if (route.request().method() === 'POST') {
      await route.fetch();
      await route.abort();
    } else {
      await route.continue();
    }
  });

  await selectSession(page, title);
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByText('workspace files')).toBeVisible();
  const toggle = page.getByRole('button', { name: /^(Trust|Trusted|Untrusted)$/ });
  await expect(toggle).toHaveText('Untrusted');

  // The browser must actually revalidate after the aborted POST: require
  // its GET trust response to arrive and finish before judging the toggle.
  const revalidation = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/workspace/trust?sessionId=${sessionId}`) &&
      res.request().method() === 'GET' &&
      res.status() === 200,
  );
  await toggle.click();
  const recovered = await revalidation;
  const recoveredBody = (await recovered.json()) as { trusted: boolean; workspace: string };
  await recovered.finished();
  expect(recoveredBody.trusted).toBe(true);
  // Revalidation settles on the committed server value, not a rollback.
  await expect(toggle).toHaveText('Trusted');
  const stored = (await (
    await request.get(`/api/workspace/trust?sessionId=${sessionId}`)
  ).json()) as { trusted: boolean };
  expect(stored.trusted).toBe(true);
});

test('a trust commit from session A reconciles session B on the same workspace', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-trust-shared-')));
  createdDirs.push(dir);
  const projectResponse = await request.post('/api/projects', { data: { path: dir } });
  expect(projectResponse.status()).toBe(201);
  const project = ((await projectResponse.json()) as { project: { id: string } }).project;
  createdProjectIds.push(project.id);
  const stamp = Date.now();
  const titleA = `Trust shared A ${stamp}`;
  const titleB = `Trust shared B ${stamp}`;
  for (const title of [titleA, titleB]) {
    const sessionResponse = await request.post('/api/sessions', {
      data: { title, projectId: project.id },
    });
    expect(sessionResponse.status()).toBe(201);
    const session = ((await sessionResponse.json()) as { session: { id: string } }).session;
    createdSessionIds.push(session.id);
  }

  // Hold A's trust POST at the browser gate until the test releases it.
  let releasePost!: () => void;
  const postGate = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  await page.route(/\/api\/workspace\/trust(\?.*)?$/, async (route) => {
    if (route.request().method() === 'POST') {
      await postGate;
    }
    await route.continue();
  });

  await selectSession(page, titleA);
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByText('workspace files')).toBeVisible();
  const toggle = page.getByRole('button', { name: /^(Trust|Trusted|Untrusted)$/ });
  await expect(toggle).toHaveText('Untrusted');
  await toggle.click();
  await expect(toggle).toHaveText('Trusted');

  // Switch to B before A's POST commits: B loads the still-old value.
  await page.locator(`button:has-text("${titleB}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(titleB);
  await expect(toggle).toHaveText('Untrusted');

  // Releasing the POST commits server-side; B reconciles live through the
  // shared trust sync even though A's toggle never settled in this panel.
  releasePost();
  await expect(toggle).toHaveText('Trusted');
});
