import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { clickNewSession } from './new-session';

/** Sessions this suite created on the server, deleted again in afterAll. */
const createdSessionIds: string[] = [];

async function createSessionViaUi(page: Page): Promise<{ id: string; title: string }> {
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await clickNewSession(page);
  const body = (await (await createdResponse).json()) as { session: { id: string; title: string } };
  createdSessionIds.push(body.session.id);
  return body.session;
}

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

async function storedPrompt(request: APIRequestContext, sessionId: string): Promise<unknown> {
  const detail = (await (await request.get(`/api/sessions/${sessionId}`)).json()) as {
    session: { systemPrompt: unknown };
  };
  return detail.session.systemPrompt;
}

function promptEditor(page: Page) {
  return page.locator('label:has-text("System prompt override") textarea');
}

async function openRunPanel(page: Page) {
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page.getByText('session settings')).toBeVisible();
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

test('run panel retries a failed save and then clears the stored prompt', async ({
  page,
  request,
}) => {
  const session = await createSessionViaUi(page);
  await openRunPanel(page);
  const prompt = promptEditor(page);
  let patchAttempts = 0;
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() === 'PATCH' && patchAttempts === 0) {
      patchAttempts += 1;
      return route.fulfill({ status: 500, json: { error: 'boom' } });
    }
    return route.fallback();
  });

  await prompt.fill('hello');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('boom')).toBeVisible();
  expect(await storedPrompt(request, session.id)).toBeNull();

  // The rejected PATCH left the baseline unchanged, so the retry sends the
  // prompt again instead of omitting it as unchanged.
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect.poll(async () => storedPrompt(request, session.id)).toBe('hello');

  await prompt.fill('');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect.poll(async () => storedPrompt(request, session.id)).toBeNull();
});

test('run panel keeps edits made while a save is in flight', async ({ page, request }) => {
  const session = await createSessionViaUi(page);
  await openRunPanel(page);
  const prompt = promptEditor(page);
  // Hold the first PATCH response until the test has made its in-flight
  // edit, so the ordering does not depend on worker speed.
  let held = false;
  let releasePatch!: () => void;
  const patchHeld = new Promise<void>((resolve) => {
    releasePatch = resolve;
  });
  let markPatchInFlight!: () => void;
  const patchInFlight = new Promise<void>((resolve) => {
    markPatchInFlight = resolve;
  });
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() === 'PATCH' && !held) {
      held = true;
      markPatchInFlight();
      await patchHeld;
    }
    return route.fallback();
  });

  await prompt.fill('first');
  const save = page.getByRole('button', { name: 'Save settings' });
  await save.click();
  await patchInFlight;
  await prompt.fill('second');
  await expect(save).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Reload', exact: true })).toBeDisabled();
  expect(await storedPrompt(request, session.id)).toBeNull();
  releasePatch();
  await expect(save).toBeEnabled();
  await expect.poll(async () => storedPrompt(request, session.id)).toBe('first');
  await save.click();
  await expect.poll(async () => storedPrompt(request, session.id)).toBe('second');
});

test('run panel persists a reverted system prompt', async ({ page, request }) => {
  const session = await createSessionViaUi(page);
  const title = `Revert panel ${session.id.slice(0, 8)}`;
  await request.patch(`/api/sessions/${session.id}`, { data: { title, systemPrompt: 'abc' } });
  await expect.poll(async () => storedPrompt(request, session.id)).toBe('abc');
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  // Parallel tests share one server: select this session explicitly instead
  // of trusting boot to pick it as the newest.
  await page.locator(`button:has-text("${title}")`).first().click();
  await openRunPanel(page);
  const prompt = promptEditor(page);
  await expect(prompt).toHaveValue('abc');

  await prompt.fill('xyz');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect.poll(async () => storedPrompt(request, session.id)).toBe('xyz');

  await prompt.fill('abc');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect.poll(async () => storedPrompt(request, session.id)).toBe('abc');
});

test('run panel omits an unchanged truncated prompt from the patch', async ({ page, request }) => {
  const session = await createSessionViaUi(page);
  const title = `Truncated panel ${session.id.slice(0, 8)}`;
  await request.patch(`/api/sessions/${session.id}`, { data: { title } });
  const real = (
    (await (await request.get(`/api/sessions/${session.id}`)).json()) as {
      session: Record<string, unknown>;
    }
  ).session;
  let patchBody: Record<string, unknown> | undefined;
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      return route.fulfill({
        status: 200,
        json: { session: { ...real, systemPrompt: 'truncated-text', status: 'idle' } },
      });
    }
    if (method === 'PATCH') {
      patchBody = route.request().postDataJSON() as Record<string, unknown>;
      return route.fallback();
    }
    return route.fallback();
  });
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${title}")`).first().click();
  await openRunPanel(page);
  const prompt = promptEditor(page);
  await expect(prompt).toHaveValue('truncated-text');

  await prompt.fill('edited');
  await prompt.fill('truncated-text');
  // Prompt alone is back at its fetched value, so change the title to
  // enable Save; the patch must still omit the untouched prompt.
  await page.locator('label:has-text("Title") input').fill(`${title} updated`);
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect.poll(() => patchBody).toBeDefined();
  expect(patchBody).not.toHaveProperty('systemPrompt');
});

test('run panel reload resyncs fields changed on the server', async ({ page, request }) => {
  const session = await createSessionViaUi(page);
  const title = `Reload panel ${session.id.slice(0, 8)}`;
  await request.patch(`/api/sessions/${session.id}`, {
    data: { title, systemPrompt: 'before reload' },
  });
  await expect.poll(async () => storedPrompt(request, session.id)).toBe('before reload');

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${title}")`).first().click();
  await openRunPanel(page);
  const prompt = promptEditor(page);
  await expect(prompt).toHaveValue('before reload');

  await request.patch(`/api/sessions/${session.id}`, {
    data: { title: `${title} updated`, systemPrompt: 'after reload' },
  });
  await expect.poll(async () => storedPrompt(request, session.id)).toBe('after reload');

  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(prompt).toHaveValue('after reload');
  await expect(page.locator('label:has-text("Title") input')).toHaveValue(`${title} updated`);
});

test('run panel disables saving while a run is active', async ({ page, request }) => {
  const session = await createSessionViaUi(page);
  const title = `Running panel ${session.id.slice(0, 8)}`;
  await request.patch(`/api/sessions/${session.id}`, { data: { title } });
  const real = (await (await request.get(`/api/sessions/${session.id}`)).json()).session;
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ status: 200, json: { session: { ...real, status: 'running' } } });
    }
    return route.fallback();
  });

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${title}")`).first().click();
  await openRunPanel(page);
  const prompt = promptEditor(page);
  await prompt.fill('edited while running');
  await expect(page.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  await expect(page.getByText('Settings can be saved after the run finishes.')).toBeVisible();
});

test('run panel reload does not overwrite edits made while it loads', async ({ page, request }) => {
  const session = await createSessionViaUi(page);
  const title = `Reload race ${session.id.slice(0, 8)}`;
  await request.patch(`/api/sessions/${session.id}`, {
    data: { title, systemPrompt: 'before reload' },
  });
  await expect.poll(async () => storedPrompt(request, session.id)).toBe('before reload');

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${title}")`).first().click();
  await openRunPanel(page);
  const prompt = promptEditor(page);
  await expect(prompt).toHaveValue('before reload');

  // Hold the reload fetch until an edit lands, then release it: the stale
  // response must not overwrite the edit.
  let releaseGet!: () => void;
  const getHeld = new Promise<void>((resolve) => {
    releaseGet = resolve;
  });
  let markGetInFlight!: () => void;
  const getInFlight = new Promise<void>((resolve) => {
    markGetInFlight = resolve;
  });
  let held = false;
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() === 'GET' && !held) {
      held = true;
      markGetInFlight();
      await getHeld;
    }
    return route.fallback();
  });

  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await getInFlight;
  await prompt.fill('edited during reload');
  releaseGet();

  await expect(prompt).toHaveValue('edited during reload');
  await expect.poll(async () => storedPrompt(request, session.id)).toBe('before reload');
});

test('run panel save disables again when edits are reverted to saved values', async ({
  page,
  request,
}) => {
  const session = await createSessionViaUi(page);
  const title = `Dirty panel ${session.id.slice(0, 8)}`;
  await request.patch(`/api/sessions/${session.id}`, {
    data: { title, systemPrompt: 'abc' },
  });
  await expect.poll(async () => storedPrompt(request, session.id)).toBe('abc');

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${title}")`).first().click();
  await openRunPanel(page);
  const prompt = promptEditor(page);
  await expect(prompt).toHaveValue('abc');

  const save = page.getByRole('button', { name: 'Save settings' });
  await prompt.fill('abc changed');
  await expect(save).toBeEnabled();
  await prompt.fill('abc');
  await expect(save).toBeDisabled();
});

test('run panel resets the model when the provider changes', async ({ page, request }) => {
  await createSessionViaUi(page);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  // Scoped to the session list: the sidebar create button has the same
  // "New session" text and would open the project picker instead.
  await page
    .locator('aside[aria-label="Sessions"] ul')
    .getByRole('button', { name: /New session/ })
    .first()
    .click();
  await openRunPanel(page);

  const config = (await (await request.get('/api/config')).json()) as {
    providers: Array<{ id: string; defaultModel: string }>;
  };
  const ollama = config.providers.find((provider) => provider.id === 'ollama');
  expect(ollama).toBeDefined();

  const modelInput = page.locator('label:has-text("Model") input');
  const before = await modelInput.inputValue();
  await page.locator('label:has-text("Provider") button').first().click();
  await page.getByRole('option', { name: 'Ollama (local)', exact: true }).click();

  await expect(modelInput).toHaveValue(ollama!.defaultModel);
  expect(await modelInput.inputValue()).not.toBe(before);
});

test('run panel edits survive switching right panel tabs', async ({ page, request }) => {
  const session = await createSessionViaUi(page);
  const title = `Tab switch panel ${session.id.slice(0, 8)}`;
  await request.patch(`/api/sessions/${session.id}`, { data: { title } });
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(title);
  await openRunPanel(page);
  const prompt = promptEditor(page);
  await prompt.fill('unsaved tab edit');

  await page.getByRole('button', { name: 'Files' }).click();
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(prompt).toHaveValue('unsaved tab edit');
});

test('run panel edits survive hiding and showing the side panel', async ({ page, request }) => {
  const session = await createSessionViaUi(page);
  const title = `Hide panel ${session.id.slice(0, 8)}`;
  await request.patch(`/api/sessions/${session.id}`, { data: { title } });
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(title);
  await openRunPanel(page);
  const prompt = promptEditor(page);
  await prompt.fill('unsaved hide edit');

  await page.getByRole('button', { name: 'Hide side panel' }).click();
  await expect(page.getByText('session settings')).toBeHidden();
  await page.getByRole('button', { name: 'Show side panel' }).click();
  await expect(prompt).toHaveValue('unsaved hide edit');
});

test('switching sessions asks before discarding dirty run settings', async ({ page, request }) => {
  const stamp = Date.now();
  const a = await createViaApi(request, `Editor A ${stamp}`);
  const b = await createViaApi(request, `Editor B ${stamp}`);
  await page.route(`**/api/sessions/${a.id}`, async (route) => {
    if (route.request().method() === 'PATCH') {
      return route.fulfill({ status: 500, json: { error: 'boom save' } });
    }
    return route.fallback();
  });
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${a.title}")`).first().click();
  await openRunPanel(page);
  await expect(page.locator('header p').first()).toHaveText(a.title);

  const prompt = promptEditor(page);
  await prompt.fill('dirty prompt');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('boom save')).toBeVisible();

  // Dismissing the discard prompt keeps the edited session on screen.
  page.once('dialog', (dialog) => void dialog.dismiss());
  await page.locator(`button:has-text("${b.title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(a.title);
  await expect(prompt).toHaveValue('dirty prompt');
  await expect(page.getByText('boom save')).toBeVisible();

  // Accepting switches; the editor reseeds from B with no stale error.
  page.once('dialog', (dialog) => void dialog.accept());
  await page.locator(`button:has-text("${b.title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(b.title);
  await expect(prompt).toHaveValue('');
  await expect(page.getByText('boom save')).toHaveCount(0);
});

test('save stays disabled during the optimistic run before the detail catches up', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const session = await createSessionViaUi(page);
  await openRunPanel(page);
  const prompt = promptEditor(page);
  await prompt.fill('dirty during run');
  const save = page.getByRole('button', { name: 'Save settings' });
  await expect(save).toBeEnabled();

  // Hold the POST: the UI run is running optimistically while the fetched
  // session detail still says idle, because no resync has landed yet.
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
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: 'data: {"type":"run_completed","status":"completed","stats":{"usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15},"toolCalls":0,"turns":1,"durationMs":12}}\n\n',
    });
  });

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('run while panel is dirty');
  await composer.press('Enter');
  await postInFlight;
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible({ timeout: 15_000 });
  // session.status is still the pre-send detail (idle); only the UI run
  // state knows a run started, and Save must respect it.
  await expect(save).toBeDisabled();
  await expect(page.getByText('Settings can be saved after the run finishes.')).toBeVisible();

  releasePost();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(save).toBeEnabled();
});

test('dropdowns stay inside the viewport: composer opens up, run panel opens down', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createSessionViaUi(page);

  async function measure() {
    return page.evaluate(() => {
      const menuEl = Array.from(document.querySelectorAll('[role="listbox"]')).find(
        (el) => el.getClientRects().length > 0,
      )!;
      // The listbox is the options scroller inside the menu shell; measure
      // the shell for bounds and walk to the root for the trigger rect.
      const menuShell = menuEl.parentElement!;
      const menu = menuShell.getBoundingClientRect();
      const trigger = menuShell.parentElement!.firstElementChild!.getBoundingClientRect();
      return {
        top: menu.top,
        bottom: menu.bottom,
        left: menu.left,
        right: menu.right,
        triggerTop: trigger.top,
        triggerBottom: trigger.bottom,
        width: window.innerWidth,
        height: window.innerHeight,
      };
    });
  }

  const composerProvider = page.locator('button[aria-haspopup="listbox"][aria-label$="Provider"]');
  await composerProvider.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  const up = await measure();
  expect(up.bottom).toBeLessThanOrEqual(up.triggerTop);
  expect(up.top).toBeGreaterThanOrEqual(0);
  expect(up.bottom).toBeLessThanOrEqual(up.height);
  expect(up.left).toBeGreaterThanOrEqual(0);
  expect(up.right).toBeLessThanOrEqual(up.width);
  await page.getByRole('option', { name: 'Ollama (local)' }).click();
  await expect(composerProvider).toContainText('Ollama (local)');

  const composerMode = page.locator(
    'button[aria-haspopup="listbox"][aria-label$="Permission mode"]',
  );
  await composerMode.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  const modeUp = await measure();
  expect(modeUp.bottom <= modeUp.triggerTop || modeUp.top >= modeUp.triggerBottom).toBe(true);
  expect(modeUp.top >= 0 && modeUp.bottom <= modeUp.height).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();
  await expect(composerMode).toBeFocused();

  // Shrinking the viewport while the menu is open re-measures it: at this
  // height the stale 256px cap would overflow the top edge, so the resized
  // menu must shrink to the space above its trigger and stay on screen.
  await composerProvider.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 320 });
  // The resize listener re-measures asynchronously; poll until it lands.
  await expect.poll(async () => (await measure()).top).toBeGreaterThanOrEqual(0);
  const shrunk = await measure();
  expect(shrunk.top).toBeGreaterThanOrEqual(0);
  expect(shrunk.bottom).toBeLessThanOrEqual(shrunk.height);
  expect(shrunk.bottom).toBeLessThanOrEqual(shrunk.triggerTop);
  expect(shrunk.bottom - shrunk.top).toBeLessThan(256);
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });

  await openRunPanel(page);
  await page.locator('label:has-text("Provider") button').first().click();
  await expect(page.getByRole('listbox')).toBeVisible();
  const down = await measure();
  expect(down.top).toBeGreaterThanOrEqual(down.triggerBottom);
  expect(down.top).toBeGreaterThanOrEqual(0);
  expect(down.bottom).toBeLessThanOrEqual(down.height);
  expect(down.left).toBeGreaterThanOrEqual(0);
  expect(down.right).toBeLessThanOrEqual(down.width);
});

test('composer dropdown wins hit-testing over overlapping empty-state suggestions', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 720 });
  await createSessionViaUi(page);
  await expect(
    page.getByRole('button', { name: 'Add an API endpoint with validation and tests' }),
  ).toBeVisible();

  const providerTrigger = page.locator('button[aria-haspopup="listbox"][aria-label$="Provider"]');
  await providerTrigger.click();
  await expect(page.getByRole('listbox')).toBeVisible();

  // Find a point where an option row and the suggestion tile overlap.
  const overlap = await page.evaluate(() => {
    const tile = Array.from(document.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Add an API endpoint with validation and tests'),
    );
    if (!tile) return null;
    const tileRect = tile.getBoundingClientRect();
    const listbox = Array.from(document.querySelectorAll('[role="listbox"]')).find(
      (el) => el.getClientRects().length > 0,
    );
    if (!listbox) return null;
    for (const option of listbox.querySelectorAll('[role="option"]')) {
      const rect = option.getBoundingClientRect();
      const x1 = Math.max(rect.left, tileRect.left);
      const x2 = Math.min(rect.right, tileRect.right);
      const y1 = Math.max(rect.top, tileRect.top);
      const y2 = Math.min(rect.bottom, tileRect.bottom);
      if (x2 - x1 > 8 && y2 - y1 > 4) {
        return {
          x: (x1 + x2) / 2,
          y: (y1 + y2) / 2,
          label: option.querySelector('span')?.textContent ?? '',
        };
      }
    }
    return null;
  });
  if (!overlap) throw new Error('provider menu does not overlap a suggestion tile at this size');

  // The topmost element at the overlapped point must be the menu option, not
  // the suggestion tile painted over it.
  const hit = await page.evaluate(({ x, y }) => {
    const element = document.elementFromPoint(x, y);
    return {
      inListbox: element?.closest('[role="listbox"]') !== null,
      optionLabel: element?.closest('[role="option"]')?.querySelector('span')?.textContent ?? null,
    };
  }, overlap);
  expect(hit.inListbox).toBe(true);
  expect(hit.optionLabel).toBe(overlap.label);

  // Clicking the covered point selects the option instead of the suggestion.
  await page.mouse.click(overlap.x, overlap.y);
  await expect(page.getByRole('listbox')).toBeHidden();
  await expect(providerTrigger).toContainText(overlap.label);
  await expect(page.locator('[data-testid="composer-input"]')).toHaveValue('');
});

test('permission mode option tooltips show beside the hovered row only', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createSessionViaUi(page);
  const modeTrigger = page.locator(
    'button[aria-haspopup="listbox"][aria-label$="Permission mode"]',
  );
  const tooltip = page.getByRole('tooltip');

  // The closed trigger has no tooltip on hover or focus.
  await modeTrigger.hover();
  await expect(tooltip).toHaveCount(0);
  await modeTrigger.focus();
  await expect(tooltip).toHaveCount(0);

  // Opening focuses the selected option but shows no tooltip until hover.
  await modeTrigger.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(tooltip).toHaveCount(0);
  for (const [name, snippet] of [
    ['Auto', 'Tools run without approval'],
    ['Default', 'Writes and shell commands need approval'],
    ['Plan', 'Read-only research'],
  ] as const) {
    const option = page.getByRole('option', { name });
    await option.hover();
    await expect(tooltip).toContainText(snippet);
    const [optionBox, box] = await Promise.all([option.boundingBox(), tooltip.boundingBox()]);
    if (!optionBox || !box) throw new Error('option or tooltip has no bounding box');
    // Immediately right of the hovered row, vertically overlapping it, at a
    // readable width, fully inside the viewport, and click-transparent.
    expect(box.x).toBeGreaterThanOrEqual(optionBox.x + optionBox.width);
    expect(box.y).toBeLessThan(optionBox.y + optionBox.height);
    expect(box.y + box.height).toBeGreaterThan(optionBox.y);
    expect(box.width).toBeGreaterThanOrEqual(200);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(1440);
    expect(box.y + box.height).toBeLessThanOrEqual(900);
    const pointerEvents = await tooltip.evaluate((el) => getComputedStyle(el).pointerEvents);
    expect(pointerEvents).toBe('none');
  }

  // Mouse leave hides the tooltip while the menu stays open.
  await page.mouse.move(720, 200);
  await expect(tooltip).toBeHidden();
  await expect(page.getByRole('listbox')).toBeVisible();

  // The tooltip never intercepts the click on the option beside it.
  await page.getByRole('option', { name: 'Plan' }).hover();
  await expect(tooltip).toContainText('Read-only research');
  await page.getByRole('option', { name: 'Plan' }).click();
  await expect(page.getByRole('listbox')).toBeHidden();
  await expect(modeTrigger).toContainText('Plan');
  await expect(tooltip).toBeHidden();

  // Reopening shows no tooltip until hover; Escape hides both the menu and
  // the tooltip while keeping focus on the trigger.
  await modeTrigger.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(tooltip).toHaveCount(0);
  await page.getByRole('option', { name: 'Auto' }).hover();
  await expect(tooltip).toContainText('Tools run without approval');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();
  await expect(tooltip).toBeHidden();
  await expect(modeTrigger).toBeFocused();

  // Narrow viewport: the right side has room for a readable tooltip once
  // the width shrinks to fit, so it stays right of the row instead of
  // flipping left and clamping over the menu.
  await page.setViewportSize({ width: 390, height: 844 });
  await modeTrigger.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(tooltip).toHaveCount(0);
  const narrowOption = page.getByRole('option', { name: 'Default' });
  // Hover near the top of the row, not the center: after the shrink below,
  // a center pointer lands within half a pixel of the next row's boundary.
  const narrowStartBox = await narrowOption.boundingBox();
  if (!narrowStartBox) throw new Error('narrow option has no starting box');
  await page.mouse.move(narrowStartBox.x + narrowStartBox.width / 2, narrowStartBox.y + 6);
  await expect(tooltip).toContainText('Writes and shell commands need approval');
  const [narrowOptionBox, narrowBox] = await Promise.all([
    narrowOption.boundingBox(),
    tooltip.boundingBox(),
  ]);
  if (!narrowOptionBox || !narrowBox) throw new Error('narrow option or tooltip has no box');
  expect(narrowBox.x).toBeGreaterThanOrEqual(narrowOptionBox.x + narrowOptionBox.width);
  expect(narrowBox.y).toBeLessThan(narrowOptionBox.y + narrowOptionBox.height);
  expect(narrowBox.y + narrowBox.height).toBeGreaterThan(narrowOptionBox.y);
  expect(narrowBox.width).toBeGreaterThanOrEqual(180);
  expect(narrowBox.x).toBeGreaterThanOrEqual(0);
  expect(narrowBox.y).toBeGreaterThanOrEqual(0);
  expect(narrowBox.x + narrowBox.width).toBeLessThanOrEqual(390);
  expect(narrowBox.y + narrowBox.height).toBeLessThanOrEqual(844);

  // Shrinking further re-measures the tooltip instead of leaving it stale
  // past the new right edge. At this width the menu flips below the
  // trigger, moving the row out from under the stationary pointer (which
  // correctly hides the tooltip on mouseleave), so hover the row again at
  // its new position before asserting the re-measured placement.
  await page.setViewportSize({ width: 320, height: 844 });
  // The flip is applied by the menu's resize measurement, so poll-hover
  // until the tooltip is back instead of assuming one frame has settled.
  await expect
    .poll(async () => {
      await narrowOption.hover();
      const text = await tooltip.textContent().catch(() => null);
      return text?.includes('Writes and shell commands need approval') ?? false;
    })
    .toBe(true);
  await expect
    .poll(async () => {
      const [optionBox, box] = await Promise.all([
        narrowOption.boundingBox(),
        tooltip.boundingBox(),
      ]);
      if (!optionBox || !box) return false;
      return (
        box.x + box.width <= 320 &&
        box.y < optionBox.y + optionBox.height &&
        box.y + box.height > optionBox.y
      );
    })
    .toBe(true);
  const [movedOptionBox, movedBox] = await Promise.all([
    narrowOption.boundingBox(),
    tooltip.boundingBox(),
  ]);
  if (!movedOptionBox || !movedBox) throw new Error('moved option or tooltip has no box');
  expect(movedBox.x + movedBox.width).toBeLessThanOrEqual(320);
  expect(movedBox.y).toBeLessThan(movedOptionBox.y + movedOptionBox.height);
  expect(movedBox.y + movedBox.height).toBeGreaterThan(movedOptionBox.y);
  expect(movedBox.width).toBeGreaterThanOrEqual(140);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });

  // Keyboard focus carries a permanent hidden description per option even
  // though the visual tooltip stays hover-only.
  await modeTrigger.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(tooltip).toHaveCount(0);
  const snippetsByMode: Record<string, string> = {
    Auto: 'Tools run without approval',
    Default: 'Writes and shell commands need approval',
    Plan: 'Read-only research',
  };
  const readDescribed = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      const id = el?.getAttribute('aria-describedby');
      return {
        label: el?.textContent?.trim() ?? '',
        id,
        text: id ? (document.getElementById(id)?.textContent ?? null) : null,
      };
    });
  let described = await readDescribed();
  expect(Object.keys(snippetsByMode)).toContain(described.label);
  expect(described.id).toBeTruthy();
  expect(described.text).toContain(snippetsByMode[described.label] ?? '');
  await expect(tooltip).toHaveCount(0);
  await page.keyboard.press('ArrowDown');
  described = await readDescribed();
  expect(Object.keys(snippetsByMode)).toContain(described.label);
  expect(described.text).toContain(snippetsByMode[described.label] ?? '');
  await expect(tooltip).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();

  // Run panel: the select sits near the right viewport edge, so the tooltip
  // falls back to the left of the row at readable width, still on screen.
  await openRunPanel(page);
  const panelTrigger = page.locator('label:has-text("Permissions") button').first();
  await panelTrigger.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(tooltip).toHaveCount(0);
  const autoOption = page.getByRole('option', { name: 'Auto' });
  await autoOption.hover();
  await expect(tooltip).toContainText('Tools run without approval');
  const [panelOptionBox, panelBox] = await Promise.all([
    autoOption.boundingBox(),
    tooltip.boundingBox(),
  ]);
  if (!panelOptionBox || !panelBox) throw new Error('panel option or tooltip has no box');
  expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(panelOptionBox.x + 1);
  expect(panelBox.width).toBeGreaterThanOrEqual(200);
  expect(panelBox.x).toBeGreaterThanOrEqual(0);
  expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(1440);
  expect(panelBox.y).toBeGreaterThanOrEqual(0);
  expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(900);
  // Portaled to the body so no scroll ancestor can clip the left fallback.
  const portal = await tooltip.evaluate((el) => ({
    parentIsBody: el.parentElement === document.body,
    inOverflow: el.closest('.overflow-y-auto') !== null,
  }));
  expect(portal.parentIsBody).toBe(true);
  expect(portal.inOverflow).toBe(false);
});
