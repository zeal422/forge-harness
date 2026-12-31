import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Selection ownership around session delete: deleting a non-active
 * session must not disturb the active one, and deleting a failed-load
 * selected session must clear its banner and load the replacement.
 * Sessions are fully mocked per test; config and the rest fall through
 * to the real server.
 */

const STATS = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  toolCalls: 0,
  turns: 0,
  durationMs: 0,
  costUsd: 0,
};
const STAMPS = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };

function summary(id: string, title: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title,
    status: 'idle',
    model: 'gpt-6.2-sol',
    providerId: 'openai',
    permissionMode: 'default',
    projectId: null,
    workspacePath: null,
    workspaceKind: 'scratch',
    messageCount: 1,
    stats: STATS,
    ...STAMPS,
    ...overrides,
  };
}

const summaryA = summary('sel-a', 'Alpha session', {
  providerId: 'anthropic',
  model: 'claude-sonnet-5-6',
  permissionMode: 'auto',
});
const summaryC = summary('sel-c', 'Charlie session', { permissionMode: 'auto' });
const summaryB = summary('sel-b', 'Beta session', {
  providerId: 'anthropic',
  model: 'claude-sonnet-5-6',
  permissionMode: 'plan',
});
const detailB = {
  ...summaryB,
  systemPrompt: null,
  todos: [],
  messages: [
    {
      id: 'b-msg-1',
      sessionId: 'sel-b',
      role: 'user',
      content: 'hello from beta',
      meta: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      toolCalls: [],
    },
  ],
};

async function mockSessions(
  page: Page,
  options: {
    list: unknown[];
    failA: boolean;
    holdB?: Promise<void>;
    failB?: boolean;
    counts?: Map<string, number>;
  },
): Promise<string[]> {
  const deletes: string[] = [];
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ status: 200, json: { sessions: options.list } });
      return;
    }
    await route.fallback();
  });
  await page.route('**/api/sessions/*', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const id = pathname.slice('/api/sessions/'.length);
    if (route.request().method() === 'DELETE') {
      deletes.push(id);
      await route.fulfill({ status: 200, json: { ok: true } });
      return;
    }
    if (route.request().method() === 'GET') {
      options.counts?.set(id, (options.counts.get(id) ?? 0) + 1);
      if (id === 'sel-a' && options.failA) {
        await route.fulfill({ status: 500, json: { error: 'boom load' } });
        return;
      }
      if (id === 'sel-b') {
        if (options.holdB) await options.holdB;
        if (options.failB) {
          await route.fulfill({ status: 500, json: { error: 'boom beta' } });
          return;
        }
        await route.fulfill({
          status: 200,
          json: { session: detailB, pending: { approvals: [], questions: [] } },
        });
        return;
      }
      await route.fulfill({
        status: 200,
        json: {
          session: {
            ...(id === 'sel-a' ? summaryA : id === 'sel-c' ? summaryC : summaryB),
            systemPrompt: null,
            todos: [],
            messages: [],
          },
          pending: { approvals: [], questions: [] },
        },
      });
      return;
    }
    await route.fallback();
  });
  return deletes;
}

async function expectBetaComposer(page: Page) {
  await expect(page.getByLabel(/Anthropic: Provider/)).toBeVisible();
  await expect(page.getByLabel(/Claude Sonnet 5.6: Model/)).toBeVisible();
  await expect(page.getByLabel(/: Permission mode/)).toContainText('Plan');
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

test('deleting a non-active session leaves the active session untouched', async ({ page }) => {
  const deletes = await mockSessions(page, { list: [summaryB, summaryA], failA: false });
  await page.goto('/');
  await expect(page.locator('header')).toContainText('Beta session');
  await expectBetaComposer(page);

  const trash = page.getByRole('button', { name: 'Delete Alpha session' });
  await trash.dispatchEvent('click');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();

  await expect(page.getByRole('button', { name: 'Delete Alpha session' })).toHaveCount(0);
  expect(deletes).toEqual(['sel-a']);
  await expect(page.locator('header')).toContainText('Beta session');
  await expect(page.getByRole('button', { name: 'Delete Beta session' })).toBeVisible();
  await expectBetaComposer(page);
});

test('deleting the committed session preserves an in-flight switch target', async ({ page }) => {
  let releaseB!: () => void;
  const holdB = new Promise<void>((resolve) => {
    releaseB = resolve;
  });
  const counts = new Map<string, number>();
  const deletes = await mockSessions(page, {
    list: [summaryA, summaryC, summaryB],
    failA: false,
    holdB,
    counts,
  });
  await page.goto('/');
  await expect(page.locator('header')).toContainText('Alpha session');

  // Start switching to B; its detail GET is held open.
  await page
    .getByRole('button', { name: /Beta session/ })
    .first()
    .click();
  await expect.poll(() => counts.get('sel-b') ?? 0).toBe(1);

  // Delete committed A while B is still loading; wait for the deletion
  // to complete (row gone) before releasing B's held response.
  const trash = page.getByRole('button', { name: 'Delete Alpha session' });
  await trash.dispatchEvent('click');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
  await expect(page.getByRole('button', { name: 'Delete Alpha session' })).toHaveCount(0, {
    timeout: 15_000,
  });
  expect(deletes).toEqual(['sel-a']);

  releaseB();
  await expect(page.locator('header')).toContainText('Beta session');
  await expectBetaComposer(page);
  expect(counts.get('sel-b')).toBe(1);
  expect(counts.get('sel-c') ?? 0).toBe(0);
});

test('failed pending switch after deleting committed resets defaults, failed replacement deletable to next', async ({
  page,
}) => {
  let releaseB!: () => void;
  const holdB = new Promise<void>((resolve) => {
    releaseB = resolve;
  });
  const counts = new Map<string, number>();
  const deletes = await mockSessions(page, {
    list: [summaryA, summaryC, summaryB],
    failA: false,
    holdB,
    failB: true,
    counts,
  });
  await page.goto('/');
  await expect(page.locator('header')).toContainText('Alpha session');
  // Alpha's settings differ from saved defaults on every axis, so the
  // defaults assertions after Beta fails prove the reset happened.
  await expect(page.getByLabel(/Anthropic: Provider/)).toBeVisible();
  await expect(page.getByLabel(/Claude Sonnet 5.6: Model/)).toBeVisible();
  await expect(page.getByLabel(/: Permission mode/)).toContainText('Auto');

  await page
    .getByRole('button', { name: /Beta session/ })
    .first()
    .click();
  await expect.poll(() => counts.get('sel-b') ?? 0).toBe(1);
  const trash = page.getByRole('button', { name: 'Delete Alpha session' });
  await trash.dispatchEvent('click');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
  await expect(page.getByRole('button', { name: 'Delete Alpha session' })).toHaveCount(0, {
    timeout: 15_000,
  });

  releaseB();
  const banner = page.locator('[role="alert"]:has-text("boom beta")');
  await expect(banner).toBeVisible();
  await expect(page.getByLabel(/OpenAI: Provider/)).toBeVisible();
  await expect(page.getByLabel(/GPT-6.2 Sol: Model/)).toBeVisible();
  await expect(page.getByLabel(/: Permission mode/)).toContainText('Default');

  // Deleting the failed replacement loads the next remaining session.
  const betaTrash = page.getByRole('button', { name: 'Delete Beta session' });
  await betaTrash.dispatchEvent('click');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
  await expect(banner).toBeHidden();
  await expect(page.locator('header')).toContainText('Charlie session');
  await expect(page.getByLabel(/: Permission mode/)).toContainText('Auto');
  expect(counts.get('sel-b')).toBe(1);
  expect(counts.get('sel-c')).toBe(1);
  expect(deletes).toEqual(['sel-a', 'sel-b']);
});

test('deleting the latest failed target loads a replacement despite retained sessionId', async ({
  page,
}) => {
  const counts = new Map<string, number>();
  const deletes = await mockSessions(page, {
    list: [summaryC, summaryA, summaryB],
    failA: true,
    failB: true,
    counts,
  });
  await page.goto('/');
  await expect(page.locator('header')).toContainText('Charlie session');

  // Delete committed Charlie: replacement Alpha is pre-selected, then
  // its load fails, leaving sessionId retained on Alpha.
  const charlieTrash = page.getByRole('button', { name: 'Delete Charlie session' });
  await charlieTrash.dispatchEvent('click');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
  await expect.poll(() => counts.get('sel-a') ?? 0).toBe(1);
  await expect(page.locator('[role="alert"]:has-text("boom load")')).toBeVisible();

  // Switch to Beta; it also fails, becoming the latest failed selection.
  await page
    .getByRole('button', { name: /Beta session/ })
    .first()
    .click();
  await expect.poll(() => counts.get('sel-b') ?? 0).toBe(1);
  await expect(page.locator('[role="alert"]:has-text("boom beta")')).toBeVisible();

  // Deleting Beta must load Alpha again (its failure banner returns),
  // not stop at the retained Alpha selection with Beta's banner cleared.
  const betaTrash = page.getByRole('button', { name: 'Delete Beta session' });
  await betaTrash.dispatchEvent('click');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();
  await expect.poll(() => counts.get('sel-a') ?? 0).toBe(2);
  await expect(page.locator('[role="alert"]:has-text("boom load")')).toBeVisible();
  expect(counts.get('sel-b')).toBe(1);
  expect(counts.get('sel-c')).toBe(1);
  expect(deletes).toEqual(['sel-c', 'sel-b']);
});

test('dialog Tab trap recaptures focus placed outside the panel', async ({ page }) => {
  await mockSessions(page, { list: [summaryB, summaryA], failA: false });
  await page.goto('/');
  await expect(page.locator('header')).toContainText('Beta session');

  const trash = page.getByRole('button', { name: 'Delete Alpha session' });
  await trash.dispatchEvent('click');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('Delete session "Alpha session"?');
  await expectUndoneEmphasis(dialog);
  const cancel = dialog.getByRole('button', { name: 'Cancel' });
  const confirm = dialog.getByRole('button', { name: 'Delete session' });
  await expect(cancel).toBeFocused();

  await page.getByRole('button', { name: 'New session' }).first().focus();
  await page.keyboard.press('Tab');
  await expect(cancel).toBeFocused();

  await page.getByRole('button', { name: 'New session' }).first().focus();
  await page.keyboard.press('Shift+Tab');
  await expect(confirm).toBeFocused();
});

test('deleting a failed-load selected session clears the banner and loads the replacement', async ({
  page,
}) => {
  const deletes = await mockSessions(page, { list: [summaryA, summaryB], failA: true });
  await page.goto('/');
  const banner = page.locator('[role="alert"]:has-text("boom load")');
  await expect(banner).toBeVisible();

  const trash = page.getByRole('button', { name: 'Delete Alpha session' });
  await trash.dispatchEvent('click');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete session' }).click();

  await expect(banner).toBeHidden();
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
  expect(deletes).toEqual(['sel-a']);
  await expect(page.getByRole('button', { name: 'Delete Alpha session' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Delete Beta session' })).toBeVisible();
  await expect(page.locator('header')).toContainText('Beta session');
  await expectBetaComposer(page);
});

test('alertdialog fits a short viewport and scrolls its controls into reach', async ({ page }) => {
  await mockSessions(page, { list: [summaryB, summaryA], failA: false });
  await page.setViewportSize({ width: 1024, height: 160 });
  await page.goto('/');
  await expect(page.locator('header')).toContainText('Beta session');

  const trash = page.getByRole('button', { name: 'Delete Alpha session' });
  await trash.dispatchEvent('click');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();

  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(15);
  expect(box!.y + box!.height).toBeLessThanOrEqual(145);
  const overflow = await dialog.evaluate((el) => ({
    overflowY: window.getComputedStyle(el).overflowY,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(overflow.overflowY).toBe('auto');
  expect(overflow.scrollHeight).toBeGreaterThan(overflow.clientHeight);

  const confirm = dialog.getByRole('button', { name: 'Delete session' });
  await confirm.scrollIntoViewIfNeeded();
  const confirmBox = await confirm.boundingBox();
  expect(confirmBox).not.toBeNull();
  expect(confirmBox!.y).toBeGreaterThanOrEqual(box!.y);
  expect(confirmBox!.y + confirmBox!.height).toBeLessThanOrEqual(box!.y + box!.height);
  expect(confirmBox!.y + confirmBox!.height).toBeLessThanOrEqual(160);

  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
});
