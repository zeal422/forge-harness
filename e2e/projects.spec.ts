import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { selectSidebarProjectFilter } from './new-session';
import { mockSettingsServer } from './settings-mock';
interface ProjectBody {
  id: string;
  name: string;
  path: string;
}

async function makeProjectFolder(
  marker = 'hello project',
): Promise<{ dir: string; marker: string }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-project-')));
  const markerPath = path.join(dir, 'marker.txt');
  fs.writeFileSync(markerPath, marker);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'app.txt'), 'nested');
  return { dir, marker: markerPath };
}

async function createProject(request: APIRequestContext, folder: string): Promise<ProjectBody> {
  const res = await request.post('/api/projects', { data: { path: folder } });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { project: ProjectBody }).project;
}

async function removeProject(request: APIRequestContext, id: string): Promise<void> {
  await request.delete(`/api/projects/${id}`).catch(() => undefined);
}

async function openSettings(page: Page): Promise<void> {
  await page.locator('button:has-text("Settings")').first().click();
  await expect(page.getByRole('dialog', { name: /Settings/ })).toBeVisible();
}

test.describe.serial('projects', () => {
  test.setTimeout(90_000);

  test('adds a project by path, starts a session in it, deletes the session, and unregisters safely', async ({
    page,
    request,
  }) => {
    const { dir, marker } = await makeProjectFolder();
    let projectId: string | null = null;
    let sessionId: string | null = null;
    try {
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await openSettings(page);
      const dialog = page.getByRole('dialog', { name: /Settings/ });
      await dialog.getByRole('button', { name: 'Projects', exact: true }).click();
      await page.getByLabel('New project folder path').fill(dir);
      await page.getByRole('button', { name: 'Add project' }).click();
      await expect(dialog.getByText(new RegExp(`Project .* added\\.`))).toBeVisible();
      const listed = await (await request.get('/api/projects')).json();
      const project = (listed.projects as ProjectBody[]).find((item) => item.path === dir)!;
      projectId = project.id;
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      // The sidebar filter lists the project, and New session offers the picker.
      await page.getByLabel(/Filter by project/).click();
      await expect(page.getByRole('option', { name: project.name, exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      const createdResponse = page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
      );
      await page.locator('button:has-text("New session")').first().click();
      const picker = page.getByRole('dialog', { name: /choose a project/i });
      await expect(picker).toBeVisible();
      // Select this test's project explicitly: the picker default follows
      // lastProjectId, which parallel specs sharing the database can change.
      await picker.getByRole('radio', { name: new RegExp(project.name) }).click();
      await picker.getByRole('button', { name: 'Start session' }).click();
      const created = (await (await createdResponse).json()) as {
        session: { id: string; projectId: string | null; workspacePath: string | null };
      };
      sessionId = created.session.id;
      expect(created.session.projectId).toBe(project.id);
      expect(created.session.workspacePath).toBe(dir);

      // The header names the project, the sidebar groups it, and the Files tab shows its real files.
      await expect(page.locator('header')).toContainText(project.name);
      await expect(page.locator('aside[aria-label="Sessions"]')).toContainText(project.name);
      await page.getByRole('button', { name: 'marker.txt' }).click();
      await expect(page.getByText('hello project')).toBeVisible();

      // Deleting the session removes the row only; the folder stays intact.
      const deleteButton = page
        .getByRole('region', { name: project.name })
        .getByRole('button', { name: 'Delete New session' });
      await deleteButton.click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
      await expect(deleteButton).toBeHidden();
      expect(fs.readFileSync(marker, 'utf8')).toBe('hello project');
      expect((await request.get('/api/projects')).status()).toBe(200);
      sessionId = null;

      // Unregistering removes registry metadata only.
      await openSettings(page);
      const again = page.getByRole('dialog', { name: /Settings/ });
      await again.getByRole('button', { name: 'Projects', exact: true }).click();
      await again
        .locator(`#settings-project-${project.id}`)
        .getByRole('button', { name: /Unregister/ })
        .click();
      const unregisterDialog = page.getByRole('alertdialog');
      await expect(unregisterDialog).toContainText('stay on disk');
      await expect(unregisterDialog).toContainText('detached from the project');
      await expect(unregisterDialog).not.toContainText('cannot be undone');
      await unregisterDialog.getByRole('button', { name: 'Unregister project' }).click();
      await expect(again.getByText(/Project unregistered/)).toBeVisible();
      expect(fs.readFileSync(marker, 'utf8')).toBe('hello project');
      const after = await (await request.get('/api/projects')).json();
      expect((after.projects as ProjectBody[]).some((item) => item.id === project.id)).toBe(false);
      projectId = null;
    } finally {
      if (sessionId) await request.delete(`/api/sessions/${sessionId}`).catch(() => undefined);
      if (projectId) await removeProject(request, projectId);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('browses folders, adds by walking the tree, and filtered New session preselects the project in the picker', async ({
    page,
    request,
  }) => {
    const { dir } = await makeProjectFolder();
    let projectId: string | null = null;
    let createdSessionId: string | null = null;
    try {
      const parent = path.dirname(dir);
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await openSettings(page);
      const dialog = page.getByRole('dialog', { name: /Settings/ });
      await dialog.getByRole('button', { name: 'Projects', exact: true }).click();
      await dialog.getByRole('button', { name: 'Browse folders…' }).click();
      const pathInput = dialog.getByLabel('Folder path', { exact: true });
      // Wait for the initial home listing to land before typing over it.
      await expect(pathInput).toHaveValue(/^\//);
      await pathInput.fill(parent);
      await dialog.getByRole('button', { name: 'Go' }).click();
      await dialog
        .locator('ul')
        .getByRole('button', { name: path.basename(dir) })
        .first()
        .click();
      await expect(pathInput).toHaveValue(dir);
      await dialog.getByRole('button', { name: 'Use this folder' }).click();
      await expect(page.getByLabel('New project folder path')).toHaveValue(dir);
      await page.getByLabel('New project name').fill('Browsed project');
      await dialog.getByRole('button', { name: 'Add project' }).click();
      await expect(dialog.getByText(/Project "Browsed project" added\./)).toBeVisible();
      projectId = (
        (await (await request.get('/api/projects')).json()) as {
          projects: ProjectBody[];
        }
      ).projects.find((item) => item.path === dir)!.id;
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      await selectSidebarProjectFilter(page, 'Browsed project');
      const createdResponse = page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
      );
      await page.locator('button:has-text("New session")').first().click();
      const picker = page.getByRole('dialog', { name: /choose a project/i });
      await expect(picker).toBeVisible();
      await expect(picker.getByRole('radio', { name: /Browsed project/ })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      await picker.getByRole('button', { name: 'Start session' }).click();
      const created = (await (await createdResponse).json()) as {
        session: { id: string; projectId: string | null };
      };
      createdSessionId = created.session.id;
      expect(created.session.projectId).toBe(projectId);
      await expect(page.getByRole('dialog', { name: /choose a project/i })).toBeHidden();
    } finally {
      if (createdSessionId)
        await request.delete(`/api/sessions/${createdSessionId}`).catch(() => undefined);
      if (projectId) await removeProject(request, projectId);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('changes a project folder through the picker and sessions follow without moving files', async ({
    page,
    request,
  }) => {
    const { dir, marker } = await makeProjectFolder('original folder');
    const moved = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-moved-')));
    const movedMarker = path.join(moved, 'marker.txt');
    fs.writeFileSync(movedMarker, 'moved folder');
    fs.writeFileSync(path.join(moved, 'newfile.txt'), 'from moved folder');
    const stamp = Date.now();
    const title = `Folder Follow ${stamp}`;
    let projectId: string | null = null;
    let sessionId: string | null = null;
    try {
      const project = await createProject(request, dir);
      projectId = project.id;
      sessionId = (
        await (await request.post('/api/sessions', { data: { projectId, title } })).json()
      ).session.id;
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await page.locator(`button:has-text("${title}")`).first().click();
      await expect(page.locator('header')).toContainText(dir);
      await openSettings(page);
      const dialog = page.getByRole('dialog', { name: /Settings/ });
      await dialog.getByRole('button', { name: 'Projects', exact: true }).click();
      await dialog
        .locator(`#settings-project-${projectId}`)
        .getByRole('button', { name: 'Change folder…' })
        .click();
      const pathInput = dialog.getByLabel('Folder path', { exact: true });
      await expect(pathInput).toHaveValue(dir);
      await pathInput.fill(moved);
      await dialog.getByRole('button', { name: 'Go' }).click();
      await expect(pathInput).toHaveValue(moved);
      await dialog.getByRole('button', { name: 'Move project here' }).click();
      await expect(dialog.getByText(/Project folder changed/)).toBeVisible();
      expect(fs.readFileSync(marker, 'utf8')).toBe('original folder');
      expect(fs.readFileSync(movedMarker, 'utf8')).toBe('moved folder');
      const detail = await (await request.get(`/api/sessions/${sessionId}`)).json();
      expect(detail.session.workspacePath).toBe(moved);

      // Without a reload the shell reflects the new folder: header follows,
      // and the Files tab reads the moved folder after its refresh.
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect
        .poll(
          async () =>
            await page.evaluate(
              (folder) => document.querySelector('header')?.textContent?.includes(folder) ?? false,
              moved,
            ),
        )
        .toBe(true);
      await page.getByRole('button', { name: 'Files', exact: true }).click();
      await expect(page.getByRole('button', { name: 'newfile.txt' })).toBeVisible();
      await page.getByRole('button', { name: 'newfile.txt' }).click();
      await expect(page.getByText('from moved folder')).toBeVisible();

      // Unregistering regroups the session under Scratch in the same view,
      // still pointing at the retained (moved) folder on disk.
      await openSettings(page);
      const again = page.getByRole('dialog', { name: /Settings/ });
      await again.getByRole('button', { name: 'Projects', exact: true }).click();
      await again
        .locator(`#settings-project-${projectId}`)
        .getByRole('button', { name: /Unregister/ })
        .click();
      await page
        .getByRole('alertdialog')
        .getByRole('button', { name: 'Unregister project' })
        .click();
      await expect(again.getByText(/Project unregistered/)).toBeVisible();
      projectId = null;
      await page.keyboard.press('Escape');
      await expect(again).toBeHidden();
      await expect(page.getByRole('region', { name: project.name })).toBeHidden();
      await expect(
        page.getByRole('region', { name: 'Scratch / no project' }).getByText(title),
      ).toBeVisible();
      await page.getByRole('button', { name: 'Run', exact: true }).click();
      // Scope the assertion to the Run panel folder cell so the header,
      // which also shows the folder, cannot satisfy it.
      await expect(page.locator(`dd[title="${moved}"]`)).toBeVisible();
      const detached = await (await request.get(`/api/sessions/${sessionId}`)).json();
      expect(detached.session.projectId).toBeNull();
      expect(detached.session.workspacePath).toBe(moved);
      expect(fs.readFileSync(marker, 'utf8')).toBe('original folder');
      expect(fs.readFileSync(movedMarker, 'utf8')).toBe('moved folder');
    } finally {
      if (sessionId) await request.delete(`/api/sessions/${sessionId}`).catch(() => undefined);
      if (projectId) await removeProject(request, projectId);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(moved, { recursive: true, force: true });
    }
  });

  test('with no projects, New session opens the picker with scratch preselected', async ({
    page,
    request,
  }) => {
    // Mock an empty project list so the chooser shows only scratch: the
    // shared database may hold projects from parallel specs. The app
    // requests /api/projects?archived=1, and Playwright globs are anchored
    // including the query string, so match with a regex instead.
    let projectGets = 0;
    await page.route(/\/api\/projects(\?.*)?$/, async (route) => {
      if (route.request().method() === 'GET') {
        projectGets += 1;
        await route.fulfill({ status: 200, json: { projects: [] } });
        return;
      }
      await route.fallback();
    });
    const created = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
    );
    await page.goto('/');
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await expect.poll(() => projectGets).toBeGreaterThan(0);
    await page.locator('button:has-text("New session")').first().click();
    const picker = page.getByRole('dialog', { name: /choose a project/i });
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('radio', { name: /No project \(scratch\)/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await picker.getByRole('button', { name: 'Start session' }).click();
    const response = await created;
    expect(response.status()).toBe(201);
    const body = (await response.json()) as {
      session: { id: string; projectId: string | null };
    };
    expect(body.session.projectId).toBeNull();
    await expect(page.getByRole('dialog', { name: /choose a project/i })).toBeHidden();
    await request.delete(`/api/sessions/${body.session.id}`).catch(() => undefined);
  });

  test('picker No project selection creates a scratch session', async ({ page, request }) => {
    // One mocked active project guarantees the picker opens regardless of
    // shared-database state; the session POST falls through to the server.
    await page.route(/\/api\/projects(\?.*)?$/, async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 200,
          json: {
            projects: [
              {
                id: 'p-mock',
                name: 'MockProj',
                path: '/tmp/mockproj',
                pinned: false,
                archived: false,
                sessionCount: 0,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
        });
        return;
      }
      await route.fallback();
    });
    await page.goto('/');
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await page.locator('button:has-text("New session")').first().click();
    const picker = page.getByRole('dialog', { name: /choose a project/i });
    await expect(picker).toBeVisible();
    const created = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
    );
    await picker.getByRole('radio', { name: /No project \(scratch\)/ }).click();
    await picker.getByRole('button', { name: 'Start session' }).click();
    const response = await created;
    expect(response.status()).toBe(201);
    const body = (await response.json()) as {
      session: { id: string; projectId: string | null };
    };
    expect(body.session.projectId).toBeNull();
    await expect(picker).toBeHidden();
    await request.delete(`/api/sessions/${body.session.id}`).catch(() => undefined);
  });

  test('resets the sidebar project filter when its project is archived or unregistered', async ({
    page,
    request,
  }) => {
    const a = await makeProjectFolder('folder a');
    const b = await makeProjectFolder('folder b');
    let projectA: ProjectBody | null = null;
    let projectB: ProjectBody | null = null;
    let sessionA: string | null = null;
    let sessionB: string | null = null;
    try {
      projectA = await createProject(request, a.dir);
      const titleA = `Filter Unregister ${Date.now()}`;
      sessionA = (
        await (
          await request.post('/api/sessions', { data: { projectId: projectA.id, title: titleA } })
        ).json()
      ).session.id;
      projectB = await createProject(request, b.dir);
      const titleB = `Filter Archive ${Date.now()}`;
      sessionB = (
        await (
          await request.post('/api/sessions', { data: { projectId: projectB.id, title: titleB } })
        ).json()
      ).session.id;

      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      const filter = page.getByLabel('Filter by project');
      await selectSidebarProjectFilter(page, projectA.name);
      await openSettings(page);
      let dialog = page.getByRole('dialog', { name: /Settings/ });
      await dialog.getByRole('button', { name: 'Projects', exact: true }).click();
      await dialog
        .locator(`#settings-project-${projectA.id}`)
        .getByRole('button', { name: /Unregister/ })
        .click();
      await page
        .getByRole('alertdialog')
        .getByRole('button', { name: 'Unregister project' })
        .click();
      await expect(dialog.getByText(/Project unregistered/)).toBeVisible();
      projectA = null;
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(filter).toContainText('All projects');
      const sidebar = page.locator('aside[aria-label="Sessions"]');
      await expect(sidebar.getByText(titleA)).toBeVisible();

      await selectSidebarProjectFilter(page, projectB.name);
      await openSettings(page);
      dialog = page.getByRole('dialog', { name: /Settings/ });
      await dialog.getByRole('button', { name: 'Projects', exact: true }).click();
      await dialog
        .locator(`#settings-project-${projectB.id}`)
        .getByRole('button', { name: 'Archive', exact: true })
        .click();
      await expect(dialog.getByText(/Project archived/)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(filter).toContainText('All projects');
      await expect(sidebar.getByText(titleB)).toBeVisible();
    } finally {
      if (sessionA) await request.delete(`/api/sessions/${sessionA}`).catch(() => undefined);
      if (sessionB) await request.delete(`/api/sessions/${sessionB}`).catch(() => undefined);
      if (projectA) await removeProject(request, projectA.id);
      if (projectB) await removeProject(request, projectB.id);
      fs.rmSync(a.dir, { recursive: true, force: true });
      fs.rmSync(b.dir, { recursive: true, force: true });
    }
  });

  test('cancelling the picker during folder registration does not start a session', async ({
    page,
    request,
  }) => {
    const seed = await makeProjectFolder('seed project');
    const target = await makeProjectFolder('target project');
    let sessionsPosts = 0;
    let releasePost!: () => void;
    const postHeld = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    let markPostStarted!: () => void;
    const postStarted = new Promise<void>((resolve) => {
      markPostStarted = resolve;
    });
    let held = false;
    try {
      await createProject(request, seed.dir);
      await page.route('**/api/sessions', async (route) => {
        if (route.request().method() === 'POST') sessionsPosts += 1;
        return route.fallback();
      });
      await page.route('**/api/projects', async (route) => {
        if (route.request().method() === 'POST' && !held) {
          held = true;
          markPostStarted();
          await postHeld;
        }
        return route.fallback();
      });
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await selectSidebarProjectFilter(page, 'All projects');
      await page.locator('button:has-text("New session")').first().click();
      const picker = page.getByRole('dialog', { name: /choose a project/i });
      await expect(picker).toBeVisible();
      await picker.getByLabel('New project folder path').fill(target.dir);
      await picker.getByRole('button', { name: 'Add folder and start' }).click();
      await postStarted;
      await picker.getByRole('button', { name: 'Cancel' }).click();
      await expect(picker).toBeHidden();
      const registrationResponse = page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/projects') && response.request().method() === 'POST',
      );
      releasePost();
      await registrationResponse;
      const registeredPaths = await page.evaluate(async () => {
        const body = (await (await fetch('/api/projects?archived=1')).json()) as {
          projects: Array<{ path: string }>;
        };
        return body.projects.map((item) => item.path);
      });
      expect(registeredPaths).toContain(target.dir);
      expect(sessionsPosts).toBe(0);
    } finally {
      releasePost();
      const listed = await (await request.get('/api/projects?archived=1')).json();
      for (const item of listed.projects as ProjectBody[]) {
        if (item.path === target.dir || item.path === seed.dir) {
          await removeProject(request, item.id);
        }
      }
      fs.rmSync(seed.dir, { recursive: true, force: true });
      fs.rmSync(target.dir, { recursive: true, force: true });
    }
  });

  test('a preview opened during a workspace refresh survives the tree response', async ({
    page,
    request,
  }) => {
    const { dir } = await makeProjectFolder('pin race folder');
    fs.writeFileSync(path.join(dir, 'README.md'), 'pinned preview body 4242');
    let projectId: string | null = null;
    let sessionId: string | null = null;
    let releaseTree!: () => void;
    const treeHeld = new Promise<void>((resolve) => {
      releaseTree = resolve;
    });
    let held = false;
    let markTreeStarted!: () => void;
    const treeStarted = new Promise<void>((resolve) => {
      markTreeStarted = resolve;
    });
    try {
      const project = await createProject(request, dir);
      projectId = project.id;
      const title = `Pin Preview ${Date.now()}`;
      sessionId = (
        await (await request.post('/api/sessions', { data: { projectId, title } })).json()
      ).session.id;
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await page.locator(`button:has-text("${title}")`).first().click();
      await page.getByRole('button', { name: 'Files', exact: true }).click();
      await expect(page.getByRole('button', { name: 'README.md' })).toBeVisible();

      await page.route('**/api/workspace**', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/api/workspace' && !held) {
          held = true;
          markTreeStarted();
          await treeHeld;
        }
        return route.fallback();
      });

      await openSettings(page);
      const dialog = page.getByRole('dialog', { name: /Settings/ });
      await dialog.getByRole('button', { name: 'Projects', exact: true }).click();
      await dialog
        .locator(`#settings-project-${projectId}`)
        .getByRole('button', { name: 'Pin', exact: true })
        .click();
      await expect(dialog.getByText(/Pinned\./)).toBeVisible();
      await treeStarted;
      const heldTreeResponse = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/api/workspace' &&
          response.request().method() === 'GET',
      );
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      await page.getByRole('button', { name: 'README.md' }).click();
      await expect(page.getByText('pinned preview body 4242')).toBeVisible();
      releaseTree();
      await heldTreeResponse;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
      await expect(page.getByText('pinned preview body 4242')).toBeVisible();
    } finally {
      releaseTree();
      if (sessionId) await request.delete(`/api/sessions/${sessionId}`).catch(() => undefined);
      if (projectId) await removeProject(request, projectId);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keeps per-project pending state across overlapping project operations', async ({
    page,
    request,
  }) => {
    const a = await makeProjectFolder('pending a');
    const b = await makeProjectFolder('pending b');
    let projectA: ProjectBody | null = null;
    let projectB: ProjectBody | null = null;
    let releaseRename!: () => void;
    const renameHeld = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });
    let markRenameStarted!: () => void;
    const renameStarted = new Promise<void>((resolve) => {
      markRenameStarted = resolve;
    });
    let held = false;
    try {
      projectA = await createProject(request, a.dir);
      projectB = await createProject(request, b.dir);
      const idA = projectA.id;
      const idB = projectB.id;
      await page.route('**/api/projects/**', async (route) => {
        if (
          route.request().method() === 'PATCH' &&
          route.request().url().includes(`/api/projects/${idA}`) &&
          !held
        ) {
          held = true;
          markRenameStarted();
          await renameHeld;
        }
        return route.fallback();
      });
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await openSettings(page);
      const dialog = page.getByRole('dialog', { name: /Settings/ });
      await dialog.getByRole('button', { name: 'Projects', exact: true }).click();
      const cardA = dialog.locator(`#settings-project-${idA}`);
      await cardA.getByLabel(`Name for ${projectA.name}`).fill('Renamed A');
      await cardA.getByRole('button', { name: 'Rename', exact: true }).click();
      await renameStarted;
      const cardB = dialog.locator(`#settings-project-${idB}`);
      await cardB.getByRole('button', { name: 'Pin', exact: true }).click();
      await expect(dialog.getByText(/Pinned\./)).toBeVisible();
      // B finished while A's rename is still in flight: only A stays pending.
      await expect(cardA.getByRole('button', { name: 'Rename', exact: true })).toBeDisabled();
      await expect(
        cardA.getByRole('button', { name: 'Rename', exact: true }).locator('svg'),
      ).toHaveCount(1);
      await expect(cardB.getByRole('button', { name: 'Unpin', exact: true })).toBeEnabled();
      releaseRename();
      await expect(cardA.locator('input').first()).toHaveValue('Renamed A');
      await expect(
        cardA.getByRole('button', { name: 'Rename', exact: true }).locator('svg'),
      ).toHaveCount(0);
    } finally {
      releaseRename();
      if (projectA) await removeProject(request, projectA.id);
      if (projectB) await removeProject(request, projectB.id);
      fs.rmSync(a.dir, { recursive: true, force: true });
      fs.rmSync(b.dir, { recursive: true, force: true });
    }
  });
  test('a late-arriving project list selects the last used project in an untouched picker', async ({
    page,
  }) => {
    let releaseProjects!: () => void;
    const projectsGate = new Promise<void>((resolve) => {
      releaseProjects = resolve;
    });
    let markProjectsFulfilled!: () => void;
    const projectsFulfilled = new Promise<void>((resolve) => {
      markProjectsFulfilled = resolve;
    });
    const alpha = {
      id: 'p-alpha',
      name: 'Alpha',
      path: '/tmp/alpha',
      pinned: false,
      archived: false,
      sessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const beta = { ...alpha, id: 'p-beta', name: 'Beta', path: '/tmp/beta' };
    await page.addInitScript(() => {
      window.localStorage.setItem('forge-last-project-id', 'p-beta');
    });
    await mockSettingsServer(page, {
      initialProjects: [alpha, beta],
      includeSourceSession: false,
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/projects' && method === 'GET') {
          await projectsGate;
          await route.fulfill({ status: 200, json: { projects: [alpha, beta] } });
          markProjectsFulfilled();
          return true;
        }
        return false;
      },
    });
    try {
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await page.locator('button:has-text("New session")').first().click();
      const picker = page.getByRole('dialog', { name: /choose a project/i });
      await expect(picker).toBeVisible();
      // The project list has not landed yet, so scratch starts selected.
      await expect(picker.getByRole('radio', { name: /No project \(scratch\)/ })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      releaseProjects();
      await projectsFulfilled;
      await expect(picker.getByRole('radio', { name: /Beta/ })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      await expect(picker.getByRole('radio', { name: /No project \(scratch\)/ })).toHaveAttribute(
        'aria-checked',
        'false',
      );
    } finally {
      releaseProjects();
    }
  });

  test('a late-arriving project list does not overwrite an explicit scratch pick', async ({
    page,
  }) => {
    let releaseProjects!: () => void;
    const projectsGate = new Promise<void>((resolve) => {
      releaseProjects = resolve;
    });
    let markProjectsFulfilled!: () => void;
    const projectsFulfilled = new Promise<void>((resolve) => {
      markProjectsFulfilled = resolve;
    });
    const alpha = {
      id: 'p-alpha',
      name: 'Alpha',
      path: '/tmp/alpha',
      pinned: false,
      archived: false,
      sessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const beta = { ...alpha, id: 'p-beta', name: 'Beta', path: '/tmp/beta' };
    await page.addInitScript(() => {
      window.localStorage.setItem('forge-last-project-id', 'p-beta');
    });
    await mockSettingsServer(page, {
      initialProjects: [alpha, beta],
      includeSourceSession: false,
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/projects' && method === 'GET') {
          await projectsGate;
          await route.fulfill({ status: 200, json: { projects: [alpha, beta] } });
          markProjectsFulfilled();
          return true;
        }
        return false;
      },
    });
    try {
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await page.locator('button:has-text("New session")').first().click();
      const picker = page.getByRole('dialog', { name: /choose a project/i });
      await expect(picker).toBeVisible();
      // Explicitly pick scratch before the project list lands.
      await picker.getByRole('radio', { name: /No project \(scratch\)/ }).click();
      releaseProjects();
      await projectsFulfilled;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
      await expect(picker.getByRole('radio', { name: /Beta/ })).toHaveAttribute(
        'aria-checked',
        'false',
      );
      await expect(picker.getByRole('radio', { name: /No project \(scratch\)/ })).toHaveAttribute(
        'aria-checked',
        'true',
      );
    } finally {
      releaseProjects();
    }
  });
});
