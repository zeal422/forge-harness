import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';

/**
 * Picker purge flow: deleting a project from the new-session picker
 * permanently deletes the project and its sessions (records only),
 * while Settings unregister keeps its detach-only contract. The
 * session list is mocked to the created session so boot selection is
 * deterministic on the shared parallel server.
 */

const cleanups: Array<() => Promise<void>> = [];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function radioName(projectName: string): RegExp {
  return new RegExp(`^${escapeRegExp(projectName)}`);
}

type Box = { x: number; y: number; width: number; height: number };

function centerY(box: Box): number {
  return box.y + box.height / 2;
}

async function expectRowGeometry(page: Page, projectName: string): Promise<void> {
  const picker = page.getByRole('dialog', { name: /choose a project/i });
  const radio = picker.getByRole('radio', { name: radioName(projectName) });
  const scratch = picker.getByRole('radio', { name: /No project \(scratch\)/ });
  const trash = picker.getByRole('button', { name: `Delete project ${projectName}` });
  await expect
    .poll(
      async () => {
        const boxes = await Promise.all([
          radio.boundingBox(),
          scratch.boundingBox(),
          trash.boundingBox(),
          radio.getByText('last used').boundingBox(),
          radio.getByText('pinned').boundingBox(),
        ]);
        if (boxes.some((box) => box === null)) return false;
        const [card, scratchBox, trashBox, lastBadge, pinnedBadge] = boxes as Box[];
        return (
          Math.abs(card!.width - scratchBox!.width) <= 1 &&
          trashBox!.x >= card!.x &&
          trashBox!.x + trashBox!.width <= card!.x + card!.width &&
          Math.abs(centerY(trashBox!) - centerY(card!)) <= 2 &&
          Math.abs(centerY(lastBadge!) - centerY(card!)) <= 2 &&
          Math.abs(centerY(pinnedBadge!) - centerY(card!)) <= 2 &&
          Math.max(lastBadge!.x + lastBadge!.width, pinnedBadge!.x + pinnedBadge!.width) <=
            trashBox!.x
        );
      },
      { timeout: 15_000 },
    )
    .toBe(true);
}

async function expectUndoneEmphasis(dialog: Locator): Promise<void> {
  const state = await dialog.evaluate((el) => {
    const spans = [...el.querySelectorAll('p span')].filter(
      (span) => span.textContent === 'cannot be undone',
    );
    const confirm = [...el.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Delete'),
    );
    return {
      count: spans.length,
      spanColor: spans.at(0) ? window.getComputedStyle(spans.at(0)!).color : null,
      confirmColor: confirm ? window.getComputedStyle(confirm).color : null,
    };
  });
  expect(state.count).toBe(1);
  expect(state.spanColor).not.toBeNull();
  expect(state.spanColor).toBe(state.confirmColor);
  await expect(dialog).toContainText('This cannot be undone.');
}

async function openPickerWithProject(
  page: Page,
  request: APIRequestContext,
): Promise<{ folder: string; projectName: string; sessionTitle: string }> {
  // Unique per call: parallel workers and repeats share the server list,
  // so a fixed title would race other instances' absence assertions.
  const sessionTitle = `Purge session ${Date.now()} ${Math.random().toString(36).slice(2, 8)}`;
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-purge-e2e-'));
  fs.writeFileSync(path.join(folder, 'marker.txt'), 'keep me on disk');
  let projectId: string | null = null;
  let sessionId: string | null = null;
  cleanups.push(async () => {
    if (sessionId) await request.delete(`/api/sessions/${sessionId}`).catch(() => undefined);
    if (projectId) await request.delete(`/api/projects/${projectId}`).catch(() => undefined);
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const created = await request.post('/api/projects', {
    data: {
      path: folder,
      name: `Purge Me ${Date.now()} ${Math.random().toString(36).slice(2, 8)}`,
    },
  });
  expect(created.status()).toBe(201);
  const project = (await created.json()).project as { id: string; name: string };
  projectId = project.id;
  const sessionRes = await request.post('/api/sessions', {
    data: { title: sessionTitle, projectId: project.id },
  });
  expect(sessionRes.status()).toBe(201);
  const session = (await sessionRes.json()).session as Record<string, unknown> & { id: string };
  sessionId = session.id;
  const pinned = await request.patch(`/api/projects/${project.id}`, {
    data: { pinned: true },
  });
  expect(pinned.status()).toBe(200);
  await page.addInitScript((id: string) => {
    window.localStorage.setItem('forge-last-project-id', id);
  }, project.id);
  await page.route('**/api/sessions', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 200, json: { sessions: [session] } });
  });
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.getByRole('button', { name: 'New session' }).first().click();
  await expect(page.getByRole('dialog', { name: /choose a project/i })).toBeVisible();
  return { folder, projectName: project.name, sessionTitle };
}

test.afterEach(async () => {
  const pending = cleanups.splice(0);
  for (const cleanup of pending) await cleanup();
});

test('picker delete purges project and sessions but never folder files', async ({
  page,
  request,
}) => {
  const nativeDialogs: string[] = [];
  page.on('dialog', (dialog) => {
    nativeDialogs.push(dialog.message());
    void dialog.dismiss().catch(() => undefined);
  });
  const { folder, projectName, sessionTitle } = await openPickerWithProject(page, request);
  const picker = page.getByRole('dialog', { name: /choose a project/i });
  const trash = page.getByRole('button', { name: `Delete project ${projectName}` });
  await expect(trash).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expectRowGeometry(page, projectName);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectRowGeometry(page, projectName);
  const noOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
  expect(noOverflow).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await picker.getByRole('radio', { name: radioName(projectName) }).click();
  await expect(picker.getByRole('radio', { name: radioName(projectName) })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await trash.click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText(`Delete project "${projectName}"?`);
  await expect(dialog).toContainText('cannot be undone');
  await expect(dialog).toContainText('all sessions in it');
  await expect(dialog).toContainText('not touched');
  await expectUndoneEmphasis(dialog);
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  // Cancel kept the project and the picker stayed open.
  await expect(picker.getByRole('radio', { name: radioName(projectName) })).toBeVisible();

  await trash.click();
  await dialog.getByRole('button', { name: 'Delete project' }).click();
  await expect(dialog).toBeHidden();
  await expect(picker.getByRole('radio', { name: radioName(projectName) })).toHaveCount(0, {
    timeout: 15_000,
  });
  // Selection fell back to a remaining radio and the picker stayed
  // open. Parallel workers create/delete their own projects, so the
  // exact fallback identity is not deterministic; assert from one DOM
  // snapshot that exactly one remaining radio is checked.
  await expect(picker).toBeVisible();
  await expect
    .poll(
      async () =>
        picker.evaluate((el, name) => {
          const radios = [...el.querySelectorAll('[role="radio"]')];
          const checked = radios.filter((radio) => radio.getAttribute('aria-checked') === 'true');
          const checkedText = checked[0]?.textContent?.trim() ?? null;
          const texts = radios.map((radio) => radio.textContent?.trim());
          return (
            checked.length === 1 &&
            checkedText !== null &&
            texts.includes(checkedText) &&
            !checkedText.includes(name)
          );
        }, projectName),
      { timeout: 15_000 },
    )
    .toBe(true);
  expect(fs.readFileSync(path.join(folder, 'marker.txt'), 'utf8')).toBe('keep me on disk');
  const projects = (await (await request.get('/api/projects')).json()).projects as Array<{
    name: string;
  }>;
  expect(projects.some((item) => item.name === projectName)).toBe(false);
  const sessions = (await (await request.get('/api/sessions')).json()).sessions as Array<{
    title: string;
  }>;
  expect(sessions.some((item) => item.title === sessionTitle)).toBe(false);
  expect(nativeDialogs).toEqual([]);
});

test('purge clears a stale session-load error banner for a purged session', async ({
  page,
  request,
}) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-purge-banner-'));
  fs.writeFileSync(path.join(folder, 'marker.txt'), 'keep me on disk');
  let bannerProjectId: string | null = null;
  let bannerSessionId: string | null = null;
  cleanups.push(async () => {
    if (bannerSessionId)
      await request.delete(`/api/sessions/${bannerSessionId}`).catch(() => undefined);
    if (bannerProjectId)
      await request.delete(`/api/projects/${bannerProjectId}`).catch(() => undefined);
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const created = await request.post('/api/projects', {
    data: {
      path: folder,
      name: `Banner Purge ${Date.now()} ${Math.random().toString(36).slice(2, 8)}`,
    },
  });
  expect(created.status()).toBe(201);
  const project = (await created.json()).project as { id: string; name: string };
  bannerProjectId = project.id;
  const sessionRes = await request.post('/api/sessions', {
    data: { title: 'Banner session', projectId: project.id },
  });
  expect(sessionRes.status()).toBe(201);
  const session = (await sessionRes.json()).session as Record<string, unknown> & { id: string };
  bannerSessionId = session.id;
  await page.route('**/api/sessions', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 200, json: { sessions: [session] } });
  });
  // Registered after the list mock so the detail GET fails at boot.
  await page.route(`**/api/sessions/${session.id}`, (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ status: 500, json: { error: 'boom load' } });
    }
    return route.fallback();
  });
  await page.goto('/');
  const banner = page.locator('[role="alert"]:has-text("boom load")');
  await expect(banner).toBeVisible();

  await page.getByRole('button', { name: 'New session' }).first().click();
  const picker = page.getByRole('dialog', { name: /choose a project/i });
  await expect(picker).toBeVisible();
  await picker.getByRole('button', { name: `Delete project ${project.name}` }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete project' }).click();

  await expect(picker.getByRole('radio', { name: radioName(project.name) })).toHaveCount(0);
  // The purged session's load error must not outlive it.
  await expect(banner).toBeHidden();
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
  await expect(picker).toBeVisible();
});

test('purging a project during session creation does not resurrect the created session', async ({
  page,
  request,
}) => {
  const { projectName } = await openPickerWithProject(page, request);
  const picker = page.getByRole('dialog', { name: /choose a project/i });
  await expect(picker).toBeVisible();

  let releaseCreated!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseCreated = resolve;
  });
  let markCreated!: () => void;
  const createdOnServer = new Promise<void>((resolve) => {
    markCreated = resolve;
  });
  let createdTitle = '';
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as { session: { title: string } };
    createdTitle = body.session.title;
    markCreated();
    await gate;
    await route.fulfill({
      status: response.status(),
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });

  await picker.getByRole('radio', { name: radioName(projectName) }).click();
  await picker.getByRole('button', { name: 'Start session' }).click();
  await createdOnServer;
  await expect(picker).toBeHidden();

  // Reopen the picker and purge the project while the creation
  // response is still held; the server-side session dies with it.
  await page.getByRole('button', { name: 'New session' }).first().click();
  await expect(picker).toBeVisible();
  await page.getByRole('button', { name: `Delete project ${projectName}` }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete project' }).click();
  await expect(picker.getByRole('radio', { name: radioName(projectName) })).toHaveCount(0, {
    timeout: 15_000,
  });
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();

  releaseCreated();
  await expect(page.getByText('was deleted before it finished creating')).toBeVisible();
  await expect(page.getByRole('button', { name: `Delete ${createdTitle}` })).toHaveCount(0);
});
