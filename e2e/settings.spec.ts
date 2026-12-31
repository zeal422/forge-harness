import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clickNewSession } from './new-session';
import { MOCK_PROVIDERS, mockSettingsServer } from './settings-mock';

// Derived from the mock fixture so provider-default changes in the fixture
// flow through instead of breaking hardcoded expectations here.
const ANTHROPIC_MOCK = MOCK_PROVIDERS.find((provider) => provider.id === 'anthropic')!;
const ANTHROPIC_DEFAULT_MODEL = ANTHROPIC_MOCK.models.find(
  (model) => model.id === ANTHROPIC_MOCK.defaultModel,
)!;

async function openSettings(page: Page): Promise<Page> {
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator('button:has-text("Settings")').first().click();
  return page;
}

function settingsDialog(page: Page) {
  return page.getByRole('dialog', { name: /Settings/ });
}

// The shared themed Select exposes its trigger by "<value>: <label>" and
// its rows as role=option buttons; drive it that way instead of the
// native <select> that selectOption/HTMLSelectElement targeted.
async function pickThemedOption(page: Page, trigger: RegExp, optionName: string) {
  await page.getByLabel(trigger).click();
  await page.getByRole('option', { name: optionName, exact: true }).click();
}

test.describe.serial('settings window', () => {
  test('opens from the sidebar, navigates sections, reflects the URL, and Escape returns focus', async ({
    page,
  }) => {
    await openSettings(page);
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Settings');
    await expect(dialog.getByRole('button', { name: 'Providers', exact: true })).toBeVisible();

    await dialog.getByRole('button', { name: 'Models', exact: true }).click();
    await expect(page).toHaveURL(/settings=models/);
    await expect(page.getByLabel('Default provider')).toBeVisible();
    // Section buttons fill the nav column: no dead strip right of the
    // labels, and the selected button's background spans the full row.
    const navBox = await dialog.locator('nav[aria-label="Settings sections"]').boundingBox();
    const modelsButton = dialog.getByRole('button', { name: 'Models', exact: true });
    const buttonBox = await modelsButton.boundingBox();
    expect(navBox).not.toBeNull();
    expect(buttonBox).not.toBeNull();
    expect(buttonBox!.width).toBeGreaterThanOrEqual(navBox!.width - 36);
    await expect(modelsButton).toHaveClass(/bg-lime/);

    // Search shows indexed results (OAuth is a provider row, not a section name).
    await page.getByLabel('Search settings').fill('oauth');
    await expect(dialog.getByRole('option', { name: /OAuth/ }).first()).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Models', exact: true })).toBeHidden();
    await page.getByLabel('Search settings').fill('');

    await dialog.getByRole('button', { name: 'Providers', exact: true }).click();
    await expect(page).toHaveURL(/settings=providers/);

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page).not.toHaveURL(/settings=/);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.activeElement?.tagName === 'BUTTON' &&
            (document.activeElement?.textContent?.includes('Settings') ?? false),
        ),
      )
      .toBe(true);
  });

  test('direct load lands on the section named in the URL', async ({ page }) => {
    await page.goto('/?settings=runtime');
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Runtime');
  });

  test('providers detail saves and removes a credential without leaking it', async ({ page }) => {
    const state = await mockSettingsServer(page);
    await openSettings(page);
    const dialog = settingsDialog(page);
    await dialog.getByLabel('Search providers').fill('DeepSeek');
    await dialog
      .getByRole('button', { name: /DeepSeek/ })
      .first()
      .click();
    const input = dialog.getByLabel('DeepSeek API key', { exact: true });
    await expect(input).toBeVisible();
    await input.fill('sk-e2e-fake-key-do-not-print');
    await dialog.getByRole('button', { name: 'Save DeepSeek API key' }).click();
    await expect(dialog.getByText('Saved API key for deepseek.')).toBeVisible();
    await expect(page.locator('body')).not.toContainText('sk-e2e-fake-key-do-not-print');
    await dialog.getByRole('button', { name: 'Remove saved DeepSeek credential' }).click();
    await expect(dialog.getByText('Disconnected deepseek.')).toBeVisible();
    expect(state.savedCredential).toBe(false);
  });

  // Real server persistence and default application for omitted fields are
  // covered by tests/api-projects-settings.test.ts; here the mocked server
  // proves the UI sends and reflects the saved values without leaking
  // transient defaults into the shared e2e database.
  test('models defaults save via the UI and reflect in config', async ({ page }) => {
    const state = await mockSettingsServer(page);
    await openSettings(page);
    const dialog = settingsDialog(page);
    await dialog.getByRole('button', { name: 'Models', exact: true }).click();
    await pickThemedOption(page, /: Default provider$/, 'Anthropic');
    await expect(page.getByLabel(`${ANTHROPIC_DEFAULT_MODEL.label}: Default model`)).toBeVisible();
    const modelValue = ANTHROPIC_DEFAULT_MODEL.id;
    await page.getByRole('button', { name: 'Save defaults' }).click();
    await expect(dialog.getByText(/Default provider and model saved/)).toBeVisible();
    expect(state.patches).toContainEqual({
      defaultProviderId: 'anthropic',
      defaultModel: modelValue,
    });
    const viaPage = await page.evaluate(async () => {
      const settings = (await (await fetch('/api/settings')).json()) as {
        settings: { defaultProviderId: string; defaultModel: string };
      };
      const config = (await (await fetch('/api/config')).json()) as {
        defaultProvider: string;
        defaultModel: string;
      };
      return { settings: settings.settings, config };
    });
    expect(viaPage.settings.defaultProviderId).toBe('anthropic');
    expect(viaPage.settings.defaultModel).toBe(modelValue);
    expect(viaPage.config.defaultProvider).toBe('anthropic');
    expect(viaPage.config.defaultModel).toBe(modelValue);
  });

  test('general section saves the default permission mode via the UI', async ({ page }) => {
    const state = await mockSettingsServer(page);
    await openSettings(page);
    const dialog = settingsDialog(page);
    await dialog.getByRole('button', { name: 'General', exact: true }).click();
    await page.getByLabel(/: Default permission mode$/).click();
    const modes = (await page.getByRole('option').allTextContents()).map((text) => text.trim());
    test.skip(!modes.includes('Plan'), 'plan mode unavailable on this deployment');
    await page.getByRole('option', { name: 'Plan', exact: true }).click();
    await page.getByRole('button', { name: 'Save mode default' }).click();
    await expect(dialog.getByText(/Default permission mode saved/)).toBeVisible();
    expect(state.patches).toContainEqual({ defaultPermissionMode: 'plan' });
    const savedMode = await page.evaluate(async () => {
      const body = (await (await fetch('/api/settings')).json()) as {
        settings: { defaultPermissionMode: string };
      };
      return body.settings.defaultPermissionMode;
    });
    expect(savedMode).toBe('plan');
  });

  test('runtime section shows diagnostics without secrets', async ({ page }) => {
    await page.goto('/?settings=runtime');
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('app version')).toBeVisible();
    await expect(dialog.getByText('database')).toBeVisible();
    await expect(dialog.getByText('access gate')).toBeVisible();
    const text = await dialog.innerText();
    expect(text).not.toMatch(/api key|bearer|secret key/i);
    expect(text).not.toMatch(/sk-[A-Za-z0-9]{8,}/);
  });

  test('search jumps to a provider result and selects it in Providers', async ({ page }) => {
    await openSettings(page);
    const dialog = settingsDialog(page);
    await page.getByLabel('Search settings').fill('DeepSeek');
    const result = dialog.getByRole('option', { name: /DeepSeek/ }).first();
    await expect(result).toBeVisible();
    await result.click();
    await expect(page).toHaveURL(/settings=providers/);
    await expect(dialog.getByLabel('DeepSeek API key', { exact: true })).toBeVisible();
    await expect(dialog.locator('#settings-provider-detail')).toContainText('DeepSeek');
  });

  test('search jumps to a project result and highlights its card', async ({ page }) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-settings-search-')));
    try {
      await mockSettingsServer(page);
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      const projectId = await page.evaluate(async (folder) => {
        const response = await fetch('/api/projects', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: folder }),
        });
        const body = (await response.json()) as { project: { id: string } };
        return body.project.id;
      }, dir);
      // Reload so the boot projects fetch includes the mocked project.
      await page.reload();
      await expect(page.getByText('FORGE').first()).toBeVisible();
      await page.locator('button:has-text("Settings")').first().click();
      const dialog = settingsDialog(page);
      await page.getByLabel('Search settings').fill(path.basename(dir));
      const result = dialog.getByRole('option', { name: new RegExp(path.basename(dir)) }).first();
      await expect(result).toBeVisible();
      await result.click();
      await expect(page).toHaveURL(/settings=projects/);
      const card = dialog.locator(`#settings-project-${projectId}`);
      await expect(card).toBeVisible();
      await expect(card).toContainText(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('search keyboard navigation, key-setting jumps, empty state, and Escape clearing', async ({
    page,
  }) => {
    await openSettings(page);
    const dialog = settingsDialog(page);
    const search = page.getByLabel('Search settings');

    await search.fill('default model');
    await dialog
      .getByRole('option', { name: /Default model/ })
      .first()
      .click();
    await expect(page).toHaveURL(/settings=models/);
    await expect(dialog.locator('#settings-default-model')).toBeVisible();

    await search.fill('permission mode');
    await dialog
      .getByRole('option', { name: /Default permission mode/ })
      .first()
      .click();
    await expect(page).toHaveURL(/settings=general/);
    await expect(dialog.locator('#settings-default-permission-mode')).toBeVisible();

    await search.fill('database');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/settings=runtime/);
    await expect(dialog.locator('#settings-runtime-database')).toBeVisible();

    await search.fill('zzz-no-such-setting');
    await expect(dialog.getByText(/No settings match/)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    await expect(search).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('saved defaults apply to a UI-created session while the old session keeps its values', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const stamp = Date.now();
    const sourceTitle = `Defaults Source ${stamp}`;
    const state = await mockSettingsServer(page, { sourceTitle });
    await page.goto('/');
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await page.locator(`button:has-text("${sourceTitle}")`).first().click();
    await expect(page.locator('header')).toContainText('openai');

    await page.locator('button:has-text("Settings")').first().click();
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Models', exact: true }).click();
    await pickThemedOption(page, /: Default provider$/, 'Anthropic');
    await expect(page.getByLabel(`${ANTHROPIC_DEFAULT_MODEL.label}: Default model`)).toBeVisible();
    const savedModel = ANTHROPIC_DEFAULT_MODEL.id;
    await page.getByRole('button', { name: 'Save defaults' }).click();
    await expect(dialog.getByText(/Default provider and model saved/)).toBeVisible();
    await dialog.getByRole('button', { name: 'General', exact: true }).click();
    await pickThemedOption(page, /: Default permission mode$/, 'Plan');
    await page.getByRole('button', { name: 'Save mode default' }).click();
    await expect(dialog.getByText(/Default permission mode saved/)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // The original session keeps its own provider, model, and mode in the
    // UI before any new session is created.
    await expect(page.locator('header')).toContainText('openai');
    await expect(page.locator('header')).toContainText('gpt-6.2-sol');
    await expect(page.locator('header')).toContainText('auto mode');
    const createdResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
    );
    await clickNewSession(page);
    const response = await createdResponse;
    // The UI regression this pins: with a session active the create payload
    // omits provider/model/mode so the server applies the saved defaults
    // (server-side application itself is covered by the Vitest API tests).
    const sentBody = (response.request().postDataJSON() ?? {}) as Record<string, unknown>;
    expect(sentBody).not.toHaveProperty('providerId');
    expect(sentBody).not.toHaveProperty('model');
    expect(sentBody).not.toHaveProperty('permissionMode');
    expect(state.posts).toEqual([sentBody]);
    const created = (await response.json()) as {
      session: { id: string; providerId: string; model: string; permissionMode: string };
    };
    expect(created.session.providerId).toBe('anthropic');
    expect(created.session.model).toBe(savedModel);
    expect(created.session.permissionMode).toBe('plan');
    await expect(page.locator('header')).toContainText('anthropic');

    // Reopening the original session shows the same values again in the UI.
    await page.locator(`button:has-text("${sourceTitle}")`).first().click();
    await expect(page.locator('header')).toContainText('openai');
    await expect(page.locator('header')).toContainText('gpt-6.2-sol');
    await expect(page.locator('header')).toContainText('auto mode');
  });

  test('boot applies the saved default permission mode with no session', async ({ page }) => {
    await page.route('**/api/config', (route) =>
      route.fulfill({
        status: 200,
        json: {
          providers: [
            {
              id: 'openai',
              label: 'OpenAI',
              models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }],
              defaultModel: 'gpt-6.2-sol',
              authMethods: ['api-key'],
              requiresAuth: true,
              configured: true,
              oauthAvailable: false,
            },
          ],
          defaultProvider: 'openai',
          models: ['gpt-6.2-sol'],
          defaultModel: 'gpt-6.2-sol',
          defaultPermissionMode: 'plan',
          permissionModes: ['auto', 'default', 'plan'],
          workspaceRoot: '/tmp/forge-boot-ws',
          llmConfigured: false,
          thinking: false,
          version: '0.0.0-test',
        },
      }),
    );
    await page.route('**/api/sessions', (route) =>
      route.fulfill({ status: 200, json: { sessions: [] } }),
    );
    await page.route('**/api/projects*', (route) =>
      route.fulfill({ status: 200, json: { projects: [] } }),
    );
    await page.goto('/');
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Plan: Permission mode/ })).toBeVisible();
  });

  test('narrow viewport keeps the window usable with stacked navigation', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?settings=providers');
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Providers', exact: true })).toBeVisible();
    await expect(page.getByLabel('Search providers')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('settings defaults show load errors with a working retry', async ({ page }) => {
    let failSettings = true;
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/settings' && method === 'GET' && failSettings) {
          await route.fulfill({ status: 500, json: { error: 'settings unavailable' } });
          return true;
        }
        return false;
      },
    });
    await openSettings(page);
    const dialog = settingsDialog(page);
    await dialog.getByRole('button', { name: 'Models', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('settings unavailable');
    await expect(dialog.getByText('Loading defaults…')).toHaveCount(0);
    failSettings = false;
    await dialog.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByLabel('Default provider')).toBeVisible();
    await expect(dialog.getByRole('alert')).toHaveCount(0);

    failSettings = true;
    await dialog.getByRole('button', { name: 'General', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('settings unavailable');
    await expect(dialog.getByText('Loading defaults…')).toHaveCount(0);
    failSettings = false;
    await dialog.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByLabel('Default permission mode')).toBeVisible();
  });

  test('providers list shows a load error with a working retry', async ({ page }) => {
    let failProviders = true;
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/providers' && method === 'GET' && failProviders) {
          await route.fulfill({ status: 500, json: { error: 'providers unavailable' } });
          return true;
        }
        return false;
      },
    });
    await openSettings(page);
    const dialog = settingsDialog(page);
    await dialog.getByRole('button', { name: 'Providers', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('providers unavailable');
    await expect(dialog.getByText('Loading providers…')).toHaveCount(0);
    failProviders = false;
    await dialog.getByRole('button', { name: 'Retry' }).click();
    await expect(dialog.getByLabel('Search providers')).toBeVisible();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
  });

  test('projects list ignores a stale refresh that resolves after an add', async ({ page }) => {
    let releaseHeld!: () => void;
    const heldResponse = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    let startedHeld!: () => void;
    const heldStarted = new Promise<void>((resolve) => {
      startedHeld = resolve;
    });
    let holdNext = false;
    let heldUsed = false;
    let markHeldFulfilled!: () => void;
    const heldFulfilled = new Promise<void>((resolve) => {
      markHeldFulfilled = resolve;
    });
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/projects' && method === 'GET' && holdNext && !heldUsed) {
          heldUsed = true;
          startedHeld();
          await heldResponse;
          await route.fulfill({ status: 200, json: { projects: [] } });
          markHeldFulfilled();
          return true;
        }
        return false;
      },
    });
    try {
      await page.goto('/?settings=projects');
      const dialog = settingsDialog(page);
      await expect(dialog.getByText(/No projects yet/)).toBeVisible();
      holdNext = true;
      const pathInput = page.getByLabel('New project folder path');
      const addButton = page.getByRole('button', { name: 'Add project' });
      const cards = dialog.locator('[data-settings-project-card]');
      await pathInput.fill('/tmp/mock-race-a');
      await addButton.click();
      await heldStarted;
      await pathInput.fill('/tmp/mock-race-b');
      await addButton.click();
      await expect(cards).toHaveCount(2);
      releaseHeld();
      await heldFulfilled;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
      await expect(cards).toHaveCount(2);
      await expect(dialog.getByText(/No projects yet/)).toHaveCount(0);
    } finally {
      releaseHeld();
    }
  });

  test('folder browser keeps a draft typed while navigation is pending', async ({ page }) => {
    let releaseGo!: () => void;
    const goHeld = new Promise<void>((resolve) => {
      releaseGo = resolve;
    });
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/projects/browse' && method === 'GET') {
          const requested = new URL(route.request().url()).searchParams.get('path');
          if (requested === null) {
            await route.fulfill({
              status: 200,
              json: { path: '/resolved/initial', parent: null, entries: [] },
            });
            return true;
          }
          if (requested === '/typed/a') {
            await goHeld;
            await route.fulfill({
              status: 200,
              json: { path: '/resolved/a', parent: null, entries: [] },
            });
            return true;
          }
          if (requested === '/typed/b') {
            await route.fulfill({
              status: 200,
              json: { path: '/resolved/b', parent: null, entries: [] },
            });
            return true;
          }
        }
        return false;
      },
    });
    try {
      await openSettings(page);
      const dialog = settingsDialog(page);
      await dialog.getByRole('button', { name: 'Projects', exact: true }).click();
      await dialog.getByRole('button', { name: 'Browse folders…' }).click();
      const input = dialog.getByLabel('Folder path', { exact: true });
      await expect(input).toHaveValue('/resolved/initial');
      await input.fill('/typed/a');
      await dialog.getByRole('button', { name: 'Go' }).click();
      await input.fill('/typed/b');
      releaseGo();
      await expect(dialog.getByText('/resolved/a')).toBeVisible();
      await expect(input).toHaveValue('/typed/b');
      await dialog.getByRole('button', { name: 'Go' }).click();
      await expect(input).toHaveValue('/resolved/b');
    } finally {
      releaseGo();
    }
  });

  test('projects list shows a load error with a working retry', async ({ page }) => {
    let failProjects = true;
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/projects' && method === 'GET' && failProjects) {
          await route.fulfill({ status: 500, json: { error: 'projects unavailable' } });
          return true;
        }
        return false;
      },
    });
    await page.goto('/?settings=projects');
    const dialog = settingsDialog(page);
    await expect(dialog.getByRole('alert')).toContainText('projects unavailable');
    await expect(dialog.getByText('Loading projects…')).toHaveCount(0);
    failProjects = false;
    await dialog.getByRole('button', { name: 'Retry' }).click();
    await expect(dialog.getByText(/No projects yet/)).toBeVisible();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
  });

  test('runtime health shows a load error with a working retry', async ({ page }) => {
    let failHealth = true;
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/health' && method === 'GET') {
          if (failHealth) {
            await route.fulfill({ status: 500, json: { error: 'health offline' } });
          } else {
            await route.fulfill({
              status: 200,
              json: {
                ok: true,
                db: true,
                llmConfigured: false,
                strandedCredentials: 0,
                gate: false,
                schemaApplied: 4,
                sweeper: true,
              },
            });
          }
          return true;
        }
        return false;
      },
    });
    await page.goto('/?settings=runtime');
    const dialog = settingsDialog(page);
    await expect(dialog.getByRole('alert')).toContainText('health offline');
    failHealth = false;
    await dialog.getByRole('button', { name: 'Retry' }).click();
    await expect(dialog.getByText(/schema v4/)).toBeVisible();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
  });

  test('folder browser disables the old listing after a failed navigation', async ({ page }) => {
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/projects/browse' && method === 'GET') {
          const requested = new URL(route.request().url()).searchParams.get('path');
          if (requested === null) {
            await route.fulfill({
              status: 200,
              json: { path: '/resolved/initial', parent: null, entries: [] },
            });
            return true;
          }
          await route.fulfill({
            status: 500,
            json: { error: 'Folder "/missing" does not exist.' },
          });
          return true;
        }
        return false;
      },
    });
    await openSettings(page);
    const dialog = settingsDialog(page);
    await dialog.getByRole('button', { name: 'Projects', exact: true }).click();
    await dialog.getByRole('button', { name: 'Browse folders…' }).click();
    const input = dialog.getByLabel('Folder path', { exact: true });
    await expect(input).toHaveValue('/resolved/initial');
    await input.fill('/missing');
    await dialog.getByRole('button', { name: 'Go' }).click();
    await expect(dialog.getByRole('alert')).toContainText('does not exist');
    await expect(dialog.getByRole('button', { name: 'Use this folder' })).toBeDisabled();
    await expect(dialog.getByText('Loading folders\u2026')).toHaveCount(0);
    await expect(dialog.getByText('No folder loaded')).toBeVisible();
  });

  test('folder browser keeps the opened folder when the path draft is edited', async ({ page }) => {
    const requestedPaths: Array<string | null> = [];
    await mockSettingsServer(page, {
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
    await openSettings(page);
    const dialog = settingsDialog(page);
    await dialog.getByRole('button', { name: 'Projects', exact: true }).click();
    const input = dialog.getByLabel('New project folder path', { exact: true });
    await input.fill('/first');
    await dialog.getByRole('button', { name: 'Browse folders…' }).click();
    await expect(dialog.locator('p[title="/first"]')).toBeVisible();
    await input.fill('/second');
    await expect(dialog.locator('p[title="/first"]')).toBeVisible();
    expect(requestedPaths.filter((requested) => requested === '/second')).toEqual([]);
  });

  test('shell project list ignores a stale boot refresh after an add', async ({ page }) => {
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let held = false;
    let markHeldFulfilled!: () => void;
    const heldFulfilled = new Promise<void>((resolve) => {
      markHeldFulfilled = resolve;
    });
    await mockSettingsServer(page, {
      handle: async ({ route, pathname, method }) => {
        if (pathname === '/api/projects' && method === 'GET' && !held) {
          held = true;
          await firstHeld;
          await route.fulfill({ status: 200, json: { projects: [] } });
          markHeldFulfilled();
          return true;
        }
        return false;
      },
    });
    try {
      await page.goto('/');
      await expect(page.getByText('FORGE').first()).toBeVisible();
      const filter = page.getByLabel('Filter by project');
      await expect(filter).toBeVisible();
      await page.locator('button:has-text("Settings")').first().click();
      const dialog = settingsDialog(page);
      await dialog.getByRole('button', { name: 'Projects', exact: true }).click();
      await page.getByLabel('New project folder path').fill('/tmp/mock-shell-race');
      await page.getByRole('button', { name: 'Add project' }).click();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await filter.click();
      await expect(
        page.getByRole('option', { name: 'mock-shell-race', exact: true }),
      ).toBeVisible();
      await page.keyboard.press('Escape');
      releaseFirst();
      await heldFulfilled;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
      await filter.click();
      await expect(
        page.getByRole('option', { name: 'mock-shell-race', exact: true }),
      ).toBeVisible();
      await page.keyboard.press('Escape');
    } finally {
      releaseFirst();
    }
  });

  test('restores the server last-project memory when localStorage is empty', async ({ page }) => {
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
    await mockSettingsServer(page, {
      initialProjects: projects,
      lastProjectId: 'p-beta',
      includeSourceSession: false,
    });
    const settingsLoaded = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/settings') && response.request().method() === 'GET',
    );
    await page.goto('/');
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await settingsLoaded;
    await page.locator('button:has-text("New session")').first().click();
    const picker = page.getByRole('dialog', { name: /choose a project/i });
    await expect(picker).toBeVisible();
    const beta = picker.getByRole('radio', { name: /Beta/ });
    await expect(beta).toContainText(/last used/);
    await expect(beta).toHaveAttribute('aria-checked', 'true');
  });

  test('deleting the last session resets the composer to saved defaults', async ({ page }) => {
    const state = await mockSettingsServer(page);
    await page.goto('/');
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await expect(page.locator('header')).toContainText('openai');
    await page.locator('button[aria-label="Delete Source session"]').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
    await expect
      .poll(() => page.locator('button[aria-label="Delete Source session"]').count())
      .toBe(0);
    await page.locator('button:has-text("New session")').first().click();
    const picker = page.getByRole('dialog', { name: /choose a project/i });
    await expect(picker).toBeVisible();
    await picker.getByRole('button', { name: 'Start session' }).click();
    await expect.poll(() => state.posts.length).toBe(1);
    expect(state.posts[0]).toMatchObject({
      providerId: 'openai',
      model: 'gpt-6.2-sol',
      permissionMode: 'default',
    });
  });

  test('saving settings defaults keeps explicit no-session composer choices', async ({ page }) => {
    await mockSettingsServer(page, { includeSourceSession: false });
    await page.goto('/');
    await expect(page.getByText('FORGE').first()).toBeVisible();
    await page.getByLabel(/: Provider$/).click();
    await page.getByRole('option', { name: 'Anthropic', exact: true }).click();
    await expect(page.getByLabel(/Anthropic: Provider/)).toBeVisible();
    await page.getByLabel(/: Model$/).click();
    await page.getByRole('option', { name: 'Claude Haiku 5.5' }).click();
    await expect(page.getByLabel(/Claude Haiku 5.5: Model/)).toBeVisible();
    await page.getByLabel(/: Permission mode$/).click();
    await page.getByRole('option', { name: /^Plan/ }).click();
    await expect(page.getByLabel(/Plan: Permission mode/)).toBeVisible();

    await page.locator('button:has-text("Settings")').first().click();
    const dialog = settingsDialog(page);
    await dialog.getByRole('button', { name: 'Models', exact: true }).click();
    await pickThemedOption(page, /: Default provider$/, 'Z.AI');
    const configRefreshed = page.waitForResponse(
      (response) => response.url().endsWith('/api/config') && response.request().method() === 'GET',
    );
    await page.getByRole('button', { name: 'Save defaults' }).click();
    await configRefreshed;
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.getByLabel(/Anthropic: Provider/)).toBeVisible();
    await expect(page.getByLabel(/Claude Haiku 5.5: Model/)).toBeVisible();
    await expect(page.getByLabel(/Plan: Permission mode/)).toBeVisible();
  });
});
