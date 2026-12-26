import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasReadableProcfs } from '../tests/helpers/procfs';

const createdSessionIds: string[] = [];
const createdProjectIds: string[] = [];
const createdDirs: string[] = [];

async function createProjectSession(
  request: APIRequestContext,
  title: string,
): Promise<{ sessionId: string; workspace: string }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-instr-')));
  createdDirs.push(dir);
  const projectResponse = await request.post('/api/projects', { data: { path: dir } });
  expect(projectResponse.status()).toBe(201);
  const project = ((await projectResponse.json()) as { project: { id: string } }).project;
  createdProjectIds.push(project.id);

  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'root guidance\n');
  const nestedDir = path.join(dir, 'src');
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.writeFileSync(path.join(nestedDir, 'AGENTS.md'), 'nested guidance\n');
  const rulesDir = path.join(dir, '.forge', 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  fs.writeFileSync(
    path.join(rulesDir, 'ts.md'),
    '---\ndescription: TS rules\npaths: [src/**/*.ts]\n---\n\nrule guidance\n',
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

test('workspace API and panel reflect root, nested, and rule instruction files', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Instruction files ${Date.now()}`;
  const { sessionId } = await createProjectSession(request, title);

  // The e2e server env points FORGE_GLOBAL_INSTRUCTIONS at a missing temp
  // file, so the summary deterministically reports no global file here.
  const apiResponse = await request.get(`/api/workspace?sessionId=${sessionId}`);
  expect(apiResponse.status()).toBe(200);
  const body = (await apiResponse.json()) as {
    instructionsFile: string | null;
    instructions: {
      global: string | null;
      root: string | null;
      nested: string[];
      rules: string[];
    };
  };
  expect(body.instructionsFile).toBe('AGENTS.md');
  // Nested and rule discovery are descriptor-bound and fail closed
  // without readable procfs, so their loaded assertions need the same
  // capability the managed server relies on (same host).
  const procfs = hasReadableProcfs();
  expect(body.instructions).toEqual({
    global: null,
    root: 'AGENTS.md',
    nested: procfs ? ['src/AGENTS.md'] : [],
    rules: procfs ? ['.forge/rules/ts.md'] : [],
  });

  await selectSession(page, title);
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByText('workspace files')).toBeVisible();
  const badge = page.locator('span[title*="Currently discovered instruction files"]');
  await expect(badge).toContainText('AGENTS.md');
  const badgeTitle = await badge.getAttribute('title');
  if (procfs) {
    expect(badgeTitle).toContain('src/AGENTS.md');
    expect(badgeTitle).toContain('.forge/rules/ts.md');
  }
});

test('workspace panel badge shows the global file basename for custom global paths', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `Global badge ${Date.now()}`;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-instr-badge-')));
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

  let globalPath = 'C:\\Users\\test\\custom-rules.md';
  await page.route(new RegExp(`/api/workspace\\?sessionId=${session.id}`), async (route) => {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        tree: { name: 'workspace', path: '.', type: 'directory', size: null, children: [] },
        workspace: dir,
        instructionsFile: null,
        instructions: { global: globalPath, root: null, nested: [], rules: [] },
      }),
    });
  });

  await selectSession(page, title);
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByText('workspace files')).toBeVisible();
  const badge = page.locator('span[title*="Currently discovered instruction files"]');
  await expect(badge).toContainText('custom-rules.md (global)');
  expect(await badge.getAttribute('title')).toContain('global: C:\\Users\\test\\custom-rules.md');

  // The default filename keeps the plain AGENTS.md (global) label.
  globalPath = '/home/tester/.config/forge/AGENTS.md';
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(badge).toContainText('AGENTS.md (global)');
});

test('workspace panel shows no instruction badge when no instruction files load', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const title = `No instructions ${Date.now()}`;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-instr-empty-')));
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

  await selectSession(page, title);
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByText('workspace files')).toBeVisible();
  await expect(page.locator('span[title*="Currently discovered instruction files"]')).toHaveCount(
    0,
  );
});
