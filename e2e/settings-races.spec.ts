import { test, expect, type Page } from '@playwright/test';
import { MOCK_PROVIDERS, MOCK_STATS, MOCK_TIMESTAMPS, mockSettingsServer } from './settings-mock';
import { selectSidebarProjectFilter } from './new-session';

async function openSettings(page: Page): Promise<Page> {
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator('button:has-text("Settings")').first().click();
  return page;
}

function settingsDialog(page: Page) {
  return page.getByRole('dialog', { name: /Settings/ });
}

// Drive the shared themed Select by trigger label and role=option rows.
async function pickThemedOption(page: Page, trigger: RegExp, optionName: string) {
  await page.getByLabel(trigger).click();
  await page.getByRole('option', { name: optionName, exact: true }).click();
}

test.describe.serial('settings window races', () => {
  test('search provider jumps preserve unsaved API key drafts', async ({ page }) => {
    await mockSettingsServer(page);
    await openSettings(page);
    const dialog = settingsDialog(page);
    await dialog.getByRole('button', { name: 'Providers', exact: true }).click();
    await dialog
      .getByRole('button', { name: /OpenAI/ })
      .first()
      .click();
    const keyInput = dialog.getByLabel('OpenAI API key', { exact: true });
    await expect(keyInput).toBeVisible();
    await keyInput.fill('draft-key-for-openai');
    // Narrow the provider list so Anthropic is filtered out, then a global
    // search jump must clear those filters to reveal it.
    await dialog.getByLabel('Search providers').fill('OpenAI');
    await page.getByLabel(/: Filter providers by status$/).click();
    await page.getByRole('option', { name: 'connected', exact: true }).click();

    await page.getByLabel('Search settings').fill('Anthropic');
    await dialog
      .getByRole('option', { name: /Anthropic/ })
      .first()
      .click();
    await expect(dialog.getByLabel('Anthropic API key', { exact: true })).toBeVisible();
    await expect(dialog.getByLabel('Search providers')).toHaveValue('');
    await expect(page.getByLabel(/all statuses: Filter providers by status/)).toBeVisible();
    await expect(dialog.getByRole('button', { name: /Anthropic/ }).first()).toBeVisible();

    await page.getByLabel('Search settings').fill('OpenAI');
    await dialog
      .getByRole('option', { name: /OpenAI/ })
      .first()
      .click();
    await expect(dialog.getByLabel('OpenAI API key', { exact: true })).toHaveValue(
      'draft-key-for-openai',
    );
  });

  test('overlapping config refreshes apply only the newest response', async ({ page }) => {
    let armHold = false;
    let heldUsed = false;
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markFirstHeld!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstHeld = resolve;
    });
    let heldBody: Record<string, unknown> | null = null;
    let markHeldFulfilled!: () => void;
    const heldFulfilled = new Promise<void>((resolve) => {
      markHeldFulfilled = resolve;
    });
    await mockSettingsServer(page, {
      includeSourceSession: false,
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/config' && method === 'GET' && armHold && !heldUsed) {
          heldUsed = true;
          heldBody = {
            providers: MOCK_PROVIDERS,
            defaultProvider: 'openai',
            models: ['gpt-6.2-sol'],
            defaultModel: 'gpt-6.2-sol',
            defaultPermissionMode: 'default',
            permissionModes: ['auto', 'default', 'plan'],
            workspaceRoot: '/tmp/forge-settings-ws',
            llmConfigured: true,
            thinking: false,
            version: '0.0.0-test',
            deployTarget: 'local',
            projectsEnabled: true,
          };
          markFirstHeld();
          await firstHeld;
          await route.fulfill({ status: 200, json: heldBody });
          markHeldFulfilled();
          return true;
        }
        return false;
      },
    });
    try {
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await page.locator('button:has-text("Settings")').first().click();
      const dialog = settingsDialog(page);
      await dialog.getByRole('button', { name: 'Models', exact: true }).click();
      armHold = true;
      await pickThemedOption(page, /: Default provider$/, 'Z.AI');
      await page.getByRole('button', { name: 'Save defaults' }).click();
      await firstStarted;
      await pickThemedOption(page, /: Default provider$/, 'Anthropic');
      await page.getByRole('button', { name: 'Save defaults' }).click();
      await expect(page.getByLabel(/Anthropic: Provider/)).toBeVisible();
      releaseFirst();
      await heldFulfilled;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
      await expect(page.getByLabel(/Anthropic: Provider/)).toBeVisible();
      await expect(page.getByLabel(/Claude Sonnet 5.6: Model/)).toBeVisible();
    } finally {
      releaseFirst();
    }
  });

  test('deleting the last session uses defaults saved while DELETE was pending', async ({
    page,
  }) => {
    let releaseDelete!: () => void;
    const deleteHeld = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    let markDeleteHeld!: () => void;
    const deleteStarted = new Promise<void>((resolve) => {
      markDeleteHeld = resolve;
    });
    let held = false;
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/sessions/source-1' && method === 'DELETE' && !held) {
          held = true;
          markDeleteHeld();
          await deleteHeld;
          await route.fulfill({ status: 200, json: { ok: true } });
          return true;
        }
        return false;
      },
    });
    try {
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await expect(page.locator('header')).toContainText('openai');
      await page.locator('button[aria-label="Delete Source session"]').click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
      await deleteStarted;
      // Save new defaults while the delete is still in flight.
      await page.locator('button:has-text("Settings")').first().click();
      const dialog = settingsDialog(page);
      await dialog.getByRole('button', { name: 'Models', exact: true }).click();
      await pickThemedOption(page, /: Default provider$/, 'Anthropic');
      await page.getByRole('button', { name: 'Save defaults' }).click();
      await expect(dialog.getByText(/Default provider and model saved/)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      releaseDelete();
      await expect
        .poll(() => page.locator('button[aria-label="Delete Source session"]').count())
        .toBe(0);
      await expect(page.getByLabel(/Anthropic: Provider/)).toBeVisible();
      await expect(page.getByLabel(/Claude Sonnet 5.6: Model/)).toBeVisible();
    } finally {
      releaseDelete();
    }
  });

  test('a late settings restore does not overwrite a project chosen while storage throws', async ({
    page,
  }) => {
    const projects = [
      {
        id: 'p-alpha',
        name: 'Alpha',
        path: '/tmp/alpha',
        pinned: false,
        archived: false,
        sessionCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'p-beta',
        name: 'Beta',
        path: '/tmp/beta',
        pinned: false,
        archived: false,
        sessionCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    let releaseSettings!: () => void;
    const settingsHeld = new Promise<void>((resolve) => {
      releaseSettings = resolve;
    });
    let markSettingsStarted!: () => void;
    const settingsStarted = new Promise<void>((resolve) => {
      markSettingsStarted = resolve;
    });
    let held = false;
    let markSettingsFulfilled!: () => void;
    const settingsFulfilled = new Promise<void>((resolve) => {
      markSettingsFulfilled = resolve;
    });
    await page.addInitScript(() => {
      const originalGet = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key: string) {
        if (key === 'forge-last-project-id') throw new Error('storage unavailable');
        return originalGet.call(this, key);
      };
    });
    await mockSettingsServer(page, {
      initialProjects: projects,
      lastProjectId: 'p-alpha',
      includeSourceSession: false,
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/settings' && method === 'GET') {
          if (!held) {
            held = true;
            markSettingsStarted();
          }
          await settingsHeld;
          // Fixed body: the held response must carry alpha regardless of any
          // PATCH the user choice made while it was pending.
          await route.fulfill({
            status: 200,
            json: {
              settings: {
                defaultProviderId: 'zai',
                defaultModel: 'glm-5.3-flash',
                defaultPermissionMode: 'default',
                lastProjectId: 'p-alpha',
              },
            },
          });
          markSettingsFulfilled();
          return true;
        }
        return false;
      },
    });
    try {
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await settingsStarted;
      await selectSidebarProjectFilter(page, 'Beta');
      releaseSettings();
      await settingsFulfilled;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
      await selectSidebarProjectFilter(page, 'All projects');
      await page.locator('button:has-text("New session")').first().click();
      const picker = page.getByRole('dialog', { name: /choose a project/i });
      await expect(picker).toBeVisible();
      const beta = picker.getByRole('radio', { name: /Beta/ });
      await expect(beta).toContainText(/last used/);
      await expect(beta).toHaveAttribute('aria-checked', 'true');
    } finally {
      releaseSettings();
    }
  });

  test('a late restored last project applies to an untouched picker selection', async ({
    page,
  }) => {
    const projects = [
      {
        id: 'p-alpha',
        name: 'Alpha',
        path: '/tmp/alpha',
        pinned: false,
        archived: false,
        sessionCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'p-beta',
        name: 'Beta',
        path: '/tmp/beta',
        pinned: false,
        archived: false,
        sessionCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    let releaseSettings!: () => void;
    const settingsHeld = new Promise<void>((resolve) => {
      releaseSettings = resolve;
    });
    let markSettingsStarted!: () => void;
    const settingsStarted = new Promise<void>((resolve) => {
      markSettingsStarted = resolve;
    });
    let held = false;
    await mockSettingsServer(page, {
      initialProjects: projects,
      lastProjectId: 'p-beta',
      includeSourceSession: false,
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/settings' && method === 'GET') {
          if (!held) {
            held = true;
            markSettingsStarted();
          }
          await settingsHeld;
          await route.fulfill({
            status: 200,
            json: {
              settings: {
                defaultProviderId: 'zai',
                defaultModel: 'glm-5.3-flash',
                defaultPermissionMode: 'default',
                lastProjectId: 'p-beta',
              },
            },
          });
          return true;
        }
        return false;
      },
    });
    try {
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await settingsStarted;
      const filter = page.getByLabel('Filter by project');
      await filter.click();
      await expect(page.getByRole('option', { name: 'Alpha', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await page.locator('button:has-text("New session")').first().click();
      const picker = page.getByRole('dialog', { name: /choose a project/i });
      await expect(picker).toBeVisible();
      const alpha = picker.getByRole('radio', { name: /Alpha/ });
      const beta = picker.getByRole('radio', { name: /Beta/ });
      await expect(alpha).toHaveAttribute('aria-checked', 'true');
      releaseSettings();
      await expect(beta).toHaveAttribute('aria-checked', 'true');
      await expect(beta).toContainText(/last used/);
    } finally {
      releaseSettings();
    }
  });

  test('first message with a selected project creates the session in that project', async ({
    page,
  }) => {
    const state = await mockSettingsServer(page, {
      initialProjects: [
        {
          id: 'p-alpha',
          name: 'Alpha',
          path: '/tmp/alpha',
          pinned: false,
          archived: false,
          sessionCount: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      includeSourceSession: false,
    });
    await page.goto('/');
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await selectSidebarProjectFilter(page, 'Alpha');
    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('hello project');
    await composer.press('Enter');
    await expect.poll(() => state.posts.length).toBe(1);
    expect(state.posts[0]).toMatchObject({ projectId: 'p-alpha' });
  });

  test('deleting the active session resets the composer when the replacement load fails', async ({
    page,
  }) => {
    const src = { providerId: 'anthropic', model: 'claude-sonnet-5-6', permissionMode: 'plan' };
    const summary = (id: string, title: string, overrides: Record<string, unknown> = {}) => ({
      id,
      title,
      status: 'idle',
      model: 'gpt-6.2-sol',
      providerId: 'openai',
      permissionMode: 'auto',
      projectId: null,
      workspacePath: null,
      workspaceKind: 'scratch',
      messageCount: 0,
      stats: MOCK_STATS,
      ...MOCK_TIMESTAMPS,
      ...overrides,
    });
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/sessions' && method === 'GET') {
          await route.fulfill({
            status: 200,
            json: {
              sessions: [
                summary('source-1', 'Source session', src),
                summary('second-1', 'Second session'),
              ],
            },
          });
          return true;
        }
        if (pathname === '/api/sessions/source-1' && method === 'GET') {
          const session = {
            ...summary('source-1', 'Source session', src),
            systemPrompt: null,
            todos: [],
            messages: [],
          };
          await route.fulfill({
            status: 200,
            json: { session, pending: { approvals: [], questions: [] } },
          });
          return true;
        }
        if (pathname === '/api/sessions/second-1' && method === 'GET') {
          await route.fulfill({ status: 500, json: { error: 'replacement boom' } });
          return true;
        }
        return false;
      },
    });
    await page.goto('/');
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await expect(page.locator('header')).toContainText('anthropic');
    await expect(page.getByLabel(/Anthropic: Provider/)).toBeVisible();
    await page.locator('button[aria-label="Delete Source session"]').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
    await expect(page.locator('[role="status"]:has-text("replacement boom")')).toBeVisible();
    await expect(page.getByLabel(/OpenAI: Provider/)).toBeVisible();
    await expect(page.getByLabel(/GPT-6.2 Sol: Model/)).toBeVisible();
    await expect(page.getByLabel(/: Permission mode/)).toContainText('Default');
    await expect(page.locator('[role="alert"]:has-text("replacement boom")')).toBeVisible();
    await page.locator('button[aria-label="Delete Second session"]').dispatchEvent('click');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
    await expect(page.locator('[role="alert"]:has-text("replacement boom")')).toBeHidden();
  });

  test('a superseded settings refresh does not overwrite saved defaults', async ({ page }) => {
    let releaseHeld!: () => void;
    const heldGate = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    let markHeldFulfilled!: () => void;
    const heldFulfilled = new Promise<void>((resolve) => {
      markHeldFulfilled = resolve;
    });
    let armHold = false;
    let patched = false;
    let heldFulfilledCount = 0;
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/settings' && method === 'PATCH') patched = true;
        // Hold every pre-PATCH GET (StrictMode may issue two) so the form
        // must work from its config seed alone until the save refresh.
        if (pathname === '/api/settings' && method === 'GET' && armHold && !patched) {
          await heldGate;
          await route.fulfill({
            status: 200,
            json: {
              settings: {
                defaultProviderId: 'zai',
                defaultModel: 'glm-5.3-flash',
                defaultPermissionMode: 'default',
                lastProjectId: null,
              },
            },
          });
          heldFulfilledCount += 1;
          markHeldFulfilled();
          return true;
        }
        return false;
      },
    });
    try {
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await page.locator('button:has-text("Settings")').first().click();
      const dialog = settingsDialog(page);
      // Arm the hold only now: the shell last-project restore GET at boot
      // must not be held with the Models refreshes.
      armHold = true;
      await dialog.getByRole('button', { name: 'Models', exact: true }).click();
      // Both initial GETs are still pending, yet the seeded form is usable.
      await expect(page.getByLabel(/OpenAI: Default provider/)).toBeVisible();
      await expect(page.getByText('Loading defaults\u2026')).toHaveCount(0);
      await pickThemedOption(page, /: Default provider$/, 'Anthropic');
      await page.getByRole('button', { name: 'Save defaults' }).click();
      // The save completes (PATCH plus its refresh) before any held GET lands.
      await expect(dialog.getByText(/Default provider and model saved/)).toBeVisible();
      await expect(page.getByRole('button', { name: 'Save defaults' })).toBeDisabled();
      releaseHeld();
      await heldFulfilled;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
      // The stale held responses must not revert the saved defaults, which
      // would make the draft dirty again and re-enable Save.
      await expect(page.getByRole('button', { name: 'Save defaults' })).toBeDisabled();
      expect(heldFulfilledCount).toBeGreaterThan(0);
    } finally {
      releaseHeld();
    }
  });

  test('project creation preserves drafts edited while the POST is in flight', async ({ page }) => {
    let releasePost!: () => void;
    const postHeld = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    let markPostStarted!: () => void;
    const postStarted = new Promise<void>((resolve) => {
      markPostStarted = resolve;
    });
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/projects' && method === 'POST') {
          markPostStarted();
          await postHeld;
          await route.fulfill({
            status: 200,
            json: {
              project: {
                id: 'p-new',
                name: 'Submitted',
                path: '/tmp/submitted',
                pinned: false,
                archived: false,
                sessionCount: 0,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
              },
            },
          });
          return true;
        }
        return false;
      },
    });
    try {
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await page.locator('button:has-text("Settings")').first().click();
      const dialog = settingsDialog(page);
      await dialog.getByRole('button', { name: 'Projects', exact: true }).click();
      const nameInput = dialog.getByLabel('New project name', { exact: true });
      const pathInput = dialog.getByLabel('New project folder path', { exact: true });
      await expect(nameInput).toBeVisible();
      await nameInput.fill('Submitted name');
      await pathInput.fill('/tmp/submitted');
      await dialog.getByRole('button', { name: 'Add project' }).click();
      await postStarted;
      await nameInput.fill('Edited name');
      await pathInput.fill('/tmp/edited');
      releasePost();
      await expect(dialog.getByText(/Project "Submitted" added\./)).toBeVisible();
      await expect(nameInput).toHaveValue('Edited name');
      await expect(pathInput).toHaveValue('/tmp/edited');
    } finally {
      releasePost();
    }
  });

  test('saving an API key preserves a draft edited while the save is in flight', async ({
    page,
  }) => {
    let releasePost!: () => void;
    const postHeld = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    let markPostStarted!: () => void;
    const postStarted = new Promise<void>((resolve) => {
      markPostStarted = resolve;
    });
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/providers/deepseek/credentials' && method === 'POST') {
          markPostStarted();
          await postHeld;
          await route.fulfill({ status: 200, json: { ok: true } });
          return true;
        }
        return false;
      },
    });
    try {
      await openSettings(page);
      const dialog = settingsDialog(page);
      await dialog.getByRole('button', { name: 'Providers', exact: true }).click();
      await dialog.getByLabel('Search providers').fill('DeepSeek');
      await dialog
        .getByRole('button', { name: /DeepSeek/ })
        .first()
        .click();
      const input = dialog.getByLabel('DeepSeek API key', { exact: true });
      await expect(input).toBeVisible();
      await input.fill('first-key');
      await dialog.getByRole('button', { name: 'Save DeepSeek API key' }).click();
      await postStarted;
      await input.fill('first-key-edited');
      releasePost();
      await expect(dialog.getByText('Saved API key for deepseek.')).toBeVisible();
      await expect(input).toHaveValue('first-key-edited');
    } finally {
      releasePost();
    }
  });

  test('a credential save clears only that provider test result', async ({ page }) => {
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/providers/deepseek/test' && method === 'POST') {
          await route.fulfill({ status: 200, json: { ok: true, detail: 'deepseek reachable 42' } });
          return true;
        }
        if (pathname === '/api/providers/openai/test' && method === 'POST') {
          await route.fulfill({ status: 200, json: { ok: true, detail: 'openai reachable 42' } });
          return true;
        }
        if (pathname === '/api/providers/deepseek/credentials' && method === 'POST') {
          await route.fulfill({ status: 200, json: { ok: true } });
          return true;
        }
        return false;
      },
    });
    await openSettings(page);
    const dialog = settingsDialog(page);
    await dialog.getByRole('button', { name: 'Providers', exact: true }).click();
    await dialog.getByLabel('Search providers').fill('DeepSeek');
    await dialog
      .getByRole('button', { name: /DeepSeek/ })
      .first()
      .click();
    await dialog.getByRole('button', { name: 'Test DeepSeek connection' }).click();
    await expect(dialog.getByText('deepseek reachable 42')).toBeVisible();
    await dialog.getByLabel('Search providers').fill('OpenAI');
    await dialog
      .getByRole('button', { name: /OpenAI/ })
      .first()
      .click();
    await dialog.getByRole('button', { name: 'Test OpenAI connection' }).click();
    await expect(dialog.getByText('openai reachable 42')).toBeVisible();
    await dialog.getByLabel('Search providers').fill('DeepSeek');
    await dialog
      .getByRole('button', { name: /DeepSeek/ })
      .first()
      .click();
    await dialog.getByLabel('DeepSeek API key', { exact: true }).fill('replacement-key');
    await dialog.getByRole('button', { name: 'Save DeepSeek API key' }).click();
    await expect(dialog.getByText('Saved API key for deepseek.')).toBeVisible();
    await expect(dialog.getByText('deepseek reachable 42')).toHaveCount(0);
    await dialog.getByLabel('Search providers').fill('OpenAI');
    await dialog
      .getByRole('button', { name: /OpenAI/ })
      .first()
      .click();
    await expect(dialog.getByText('openai reachable 42')).toBeVisible();
  });

  test('the picker folder browser keeps the opened folder when the path draft is edited', async ({
    page,
  }) => {
    const requestedPaths: Array<string | null> = [];
    await mockSettingsServer(page, {
      initialProjects: [
        {
          id: 'p-alpha',
          name: 'Alpha',
          path: '/tmp/alpha',
          pinned: false,
          archived: false,
          sessionCount: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      includeSourceSession: false,
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/projects/browse' && method === 'GET') {
          const requested = new URL(route.request().url()).searchParams.get('path');
          requestedPaths.push(requested);
          await route.fulfill({
            status: 200,
            json: { path: requested ?? '/resolved/initial', parent: null, entries: [] },
          });
          return true;
        }
        return false;
      },
    });
    await page.goto('/');
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await page.locator('button:has-text("New session")').first().click();
    const picker = page.getByRole('dialog', { name: /choose a project/i });
    await expect(picker).toBeVisible();
    const input = picker.getByLabel('New project folder path', { exact: true });
    await input.fill('/first');
    await picker.getByRole('button', { name: 'Browse folders…' }).click();
    await expect(picker.locator('p[title="/first"]')).toBeVisible();
    await input.fill('/second');
    await expect(picker.locator('p[title="/first"]')).toBeVisible();
    expect(requestedPaths.filter((requested) => requested === '/second')).toEqual([]);
  });

  test('a Scratch sidebar filter preselects scratch in the picker over the last used project', async ({
    page,
  }) => {
    await mockSettingsServer(page, {
      initialProjects: [
        {
          id: 'p-alpha',
          name: 'Alpha',
          path: '/tmp/alpha',
          pinned: false,
          archived: false,
          sessionCount: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'p-beta',
          name: 'Beta',
          path: '/tmp/beta',
          pinned: false,
          archived: false,
          sessionCount: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      lastProjectId: 'p-beta',
      includeSourceSession: false,
    });
    await page.goto('/');
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await selectSidebarProjectFilter(page, 'Scratch / no project');
    await page.locator('button:has-text("New session")').first().click();
    const picker = page.getByRole('dialog', { name: /choose a project/i });
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('radio', { name: /No project \(scratch\)/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(picker.getByRole('radio', { name: /Beta/ })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });
  test('settings dialog footprint is stable across sections and selects are themed', async ({
    page,
  }) => {
    await mockSettingsServer(page);
    await openSettings(page);
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('select')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Models', exact: true }).click();
    await page.getByLabel(/: Default provider$/).click();
    await expect(page.locator('[data-selected="true"]')).toHaveClass(/bg-lime/);
    await page.locator('[data-selected="true"]').click();
    const sections = ['Providers', 'Models', 'General', 'Projects', 'Runtime'];
    const measureAll = async () => {
      const boxes = [];
      for (const label of sections) {
        await dialog.getByRole('button', { name: label, exact: true }).click();
        await expect(dialog).toHaveAttribute('aria-label', `Settings, ${label} section`);
        boxes.push((await dialog.boundingBox())!);
      }
      return boxes;
    };
    const assertStable = (boxes: Array<{ width: number; height: number }>) => {
      const spread = (values: number[]) => Math.max(...values) - Math.min(...values);
      expect(spread(boxes.map((b) => b.width))).toBeLessThanOrEqual(1);
      expect(spread(boxes.map((b) => b.height))).toBeLessThanOrEqual(1);
    };
    assertStable(await measureAll());
    await page.setViewportSize({ width: 390, height: 844 });
    assertStable(await measureAll());
  });
});
