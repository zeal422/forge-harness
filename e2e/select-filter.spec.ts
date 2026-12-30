import { expect, test, type Page } from '@playwright/test';
import { clickNewSession } from './new-session';

/** Sessions this suite created on the server, deleted again in afterAll. */
const createdSessionIds: string[] = [];

/** Session list served by the mocked GET /api/sessions; set after create. */
let mockedListSessions: Array<Record<string, unknown>> = [];

async function createSessionViaUi(page: Page): Promise<Record<string, unknown> & { id: string }> {
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await clickNewSession(page);
  const body = (await (await createdResponse).json()) as {
    session: Record<string, unknown> & { id: string };
  };
  createdSessionIds.push(body.session.id);
  mockedListSessions = [body.session];
  return body.session;
}

/**
 * Reloads and deterministically selects the session this test created.
 * Boot auto-loads sessions[0], which under parallel runs can be another
 * worker's session; if that load starts after our click, its generation is
 * the latest and its commit overrides the composer provider/model
 * mid-test. Waiting for the first detail load to finish before clicking
 * makes our selection the last load started, and waiting for our own
 * detail response plus the OpenAI trigger settles the commit.
 */
async function selectOwnSession(page: Page, sessionId: string, title: string): Promise<void> {
  const firstDetail = page.waitForResponse(
    (response) =>
      /\/api\/sessions\/[^/]+$/.test(response.url()) && response.request().method() === 'GET',
  );
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await firstDetail;
  const detailResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/sessions/${sessionId}`) &&
      response.request().method() === 'GET',
  );
  await page.getByPlaceholder('Search sessions').fill(title);
  await page.locator(`button:has-text("${title}")`).first().click();
  await detailResponse;
  await expect(
    page.locator('button[aria-haspopup="listbox"][aria-label$="Provider"]'),
  ).toContainText('OpenAI');
}

interface MockConfigBody {
  providers: Array<{ id: string; configured: boolean; models: Array<{ id: string }> }>;
  defaultProvider: string;
  defaultModel: string;
  models: string[];
}

/**
 * Rewrites the real /api/config payload so the configured flags are
 * deterministic regardless of keys present in the server environment, then
 * reloads so the shell boots from the mocked config.
 */
async function mockConfigProviders(
  page: Page,
  markConfigured: (id: string) => boolean,
): Promise<void> {
  // Boot auto-loads sessions[0]; on the shared parallel server that can be
  // another worker's session (possibly running/polling), whose late commits
  // override this page's composer. Serve only this test's own session.
  mockedListSessions = [];
  await page.route('**/api/sessions', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 200, json: { sessions: mockedListSessions } });
  });
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as MockConfigBody;
    for (const provider of body.providers) provider.configured = markConfigured(provider.id);
    const openai = body.providers.find((provider) => provider.id === 'openai');
    body.defaultProvider = 'openai';
    body.defaultModel = 'gpt-6.2-sol';
    body.models = openai?.models.map((model) => model.id) ?? [];
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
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

test('composer provider menu filters the full catalog down to a late-index provider', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // Every provider configured: the full 30-preset catalog is selectable, so
  // the >12 filter path is exercised with NVIDIA NIM at index 20.
  await mockConfigProviders(page, () => true);
  const created = await createSessionViaUi(page);
  const sessionId = created.id;
  const title = `Filter catalog ${Date.now()} ${Math.random().toString(36).slice(2, 8)}`;
  const patched = await request.patch(`/api/sessions/${sessionId}`, {
    data: { providerId: 'openai', model: 'gpt-6.2-sol', title },
  });
  expect(patched.ok()).toBe(true);
  mockedListSessions = [{ ...created, title, providerId: 'openai', model: 'gpt-6.2-sol' }];
  await selectOwnSession(page, sessionId, title);

  const providerTrigger = page.locator('button[aria-haspopup="listbox"][aria-label$="Provider"]');
  const modelTrigger = page.locator('button[aria-haspopup="listbox"][aria-label$="Model"]');
  const searchbox = page.getByRole('searchbox', { name: 'Filter options' });

  await providerTrigger.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  // The real catalog carries 30 providers, and the filter takes focus on open.
  await expect(page.getByRole('option')).toHaveCount(30);
  await expect(searchbox).toBeVisible();
  await expect(searchbox).toBeFocused();

  await searchbox.fill('nvid');
  await expect(page.getByRole('option', { name: 'NVIDIA NIM' })).toBeVisible();
  await expect(page.getByRole('option', { name: 'OpenAI' })).toHaveCount(0);

  await searchbox.fill('zzzz');
  await expect(page.getByText('No matches')).toBeVisible();
  await expect(page.getByRole('option')).toHaveCount(0);

  await searchbox.fill('');
  await expect(page.getByRole('option')).toHaveCount(30);
  await searchbox.fill('nvid');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(providerTrigger).toContainText('NVIDIA NIM');
  await expect(modelTrigger).toContainText('Kimi K3.1 Pro');
  await expect(page.getByRole('listbox')).toBeHidden();
  // Keyboard selection from the menu returns focus to the trigger.
  await expect(providerTrigger).toBeFocused();

  // The NVIDIA model list carries the free-endpoint general chat models.
  await modelTrigger.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(page.getByRole('option')).toHaveCount(14);
  await expect(page.getByRole('option', { name: 'Nemotron 3 Ultra 550B A55B' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();

  // Reopening clears the query and scrolls the selected provider into view.
  await providerTrigger.click();
  await expect(searchbox).toBeVisible();
  await expect(searchbox).toHaveValue('');
  await expect(page.getByRole('option')).toHaveCount(30);
  const selectedInView = await page.evaluate(() => {
    const listbox = Array.from(document.querySelectorAll('[role="listbox"]')).find(
      (el) => el.getClientRects().length > 0,
    );
    const selected = listbox?.querySelector('[role="option"][aria-selected="true"]');
    if (!listbox || !selected) return false;
    const menu = listbox.getBoundingClientRect();
    const row = selected.getBoundingClientRect();
    return row.top >= menu.top && row.bottom <= menu.bottom;
  });
  expect(selectedInView).toBe(true);

  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();
  await expect(providerTrigger).toBeFocused();

  // Enter that only confirms an IME composition must not select an option;
  // the next plain Enter in the filter selects the first match.
  await providerTrigger.click();
  await searchbox.fill('deep');
  await expect(page.getByRole('option', { name: 'DeepSeek' })).toBeVisible();
  await searchbox.evaluate((el) => {
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }),
    );
  });
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(providerTrigger).toContainText('NVIDIA NIM');
  await page.keyboard.press('Enter');
  await expect(providerTrigger).toContainText('DeepSeek');
  await expect(page.getByRole('listbox')).toBeHidden();
  // Direct filter Enter selection also returns focus to the trigger.
  await expect(providerTrigger).toBeFocused();

  // Short lists keep the plain menu with no filter box.
  const modeTrigger = page.locator(
    'button[aria-haspopup="listbox"][aria-label$="Permission mode"]',
  );
  await modeTrigger.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(searchbox).toHaveCount(0);
  await expect(page.getByRole('option')).toHaveCount(3);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();
});

test('composer provider menu shows only configured, local, and current providers', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // Only NVIDIA carries a credential; the current OpenAI default and the
  // credential-free local runtimes stay selectable, the rest are hidden.
  await mockConfigProviders(page, (id) => id === 'nvidia');
  const created = await createSessionViaUi(page);
  const sessionId = created.id;
  // Pin the session's provider through the API so the current-provider rule
  // does not depend on whatever default the shared server resolved.
  const title = `Filter configured ${Date.now()} ${Math.random().toString(36).slice(2, 8)}`;
  const patched = await request.patch(`/api/sessions/${sessionId}`, {
    data: { providerId: 'openai', model: 'gpt-6.2-sol', title },
  });
  expect(patched.ok()).toBe(true);
  mockedListSessions = [{ ...created, title, providerId: 'openai', model: 'gpt-6.2-sol' }];
  await selectOwnSession(page, sessionId, title);

  const providerTrigger = page.locator('button[aria-haspopup="listbox"][aria-label$="Provider"]');
  const modelTrigger = page.locator('button[aria-haspopup="listbox"][aria-label$="Model"]');

  await providerTrigger.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(page.getByRole('option')).toHaveCount(6);
  await expect(page.getByRole('searchbox', { name: 'Filter options' })).toHaveCount(0);
  await expect(page.getByRole('option', { name: 'OpenAI' })).toBeVisible();
  await expect(page.getByRole('option', { name: 'NVIDIA NIM' })).toBeVisible();
  await expect(page.getByRole('option', { name: /Ollama/ })).toBeVisible();
  await expect(page.getByRole('option', { name: 'Anthropic' })).toHaveCount(0);
  await expect(page.getByRole('option', { name: 'DeepSeek' })).toHaveCount(0);

  await page.getByRole('option', { name: 'NVIDIA NIM' }).click();
  await expect(providerTrigger).toContainText('NVIDIA NIM');
  await expect(modelTrigger).toContainText('Kimi K3.1 Pro');

  // The updated NVIDIA model list is exposed, free-endpoint models included.
  await modelTrigger.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(page.getByRole('option')).toHaveCount(14);
  await expect(page.getByRole('option', { name: 'Nemotron 3 Ultra 550B A55B' })).toBeVisible();
  await expect(page.getByRole('option', { name: 'Nemotron 3.5 Bolt E4B' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();
});
