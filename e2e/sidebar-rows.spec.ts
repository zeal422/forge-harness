import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

/**
 * Sidebar session row layout: title plus time/count on line 1, the model
 * alone on line 2. The session list is mocked to serve only this test's
 * imported session so boot auto-load cannot substitute another worker's.
 */

const LONG_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
const createdSessionIds: string[] = [];

async function importSession(page: Page, request: APIRequestContext): Promise<string> {
  const title = `Sidebar row ${Date.now()} ${Math.random().toString(36).slice(2, 8)}`;
  const imported = await request.post('/api/sessions/import', {
    data: {
      format: 'forge-session',
      version: 1,
      session: { title, model: LONG_MODEL, providerId: 'cerebras' },
      messages: [
        { role: 'user', content: 'First message for the sidebar row fixture.' },
        { role: 'assistant', content: 'Second message.' },
        { role: 'user', content: 'Third message.' },
      ],
      todos: [],
    },
  });
  expect(imported.ok()).toBeTruthy();
  const body = (await imported.json()) as { session: Record<string, unknown> & { id: string } };
  createdSessionIds.push(body.session.id);
  await page.route('**/api/sessions', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 200, json: { sessions: [body.session] } });
  });
  await page.goto('/');
  return title;
}

interface RowGeometry {
  titleCenterY: number;
  metaCenterY: number;
  metaText: string;
  modelTop: number;
  titleBottom: number;
  modelHeight: number;
  modelScrollWidth: number;
  modelClientWidth: number;
  modelTitle: string | null;
  modelTextRight: number;
  metaTextRight: number;
  deleteLeft: number;
}

async function measureRow(page: Page, title: string): Promise<RowGeometry> {
  return page.evaluate((rowTitle) => {
    // The hidden desktop aside also matches at narrow widths; the open
    // sessions dialog (drawer) is the rendered one there.
    const root = document.querySelector('[role="dialog"][aria-label="Sessions"]') ?? document;
    const row = [...root.querySelectorAll('aside button')].find((el) =>
      el.textContent?.includes(rowTitle),
    )!;
    const spans = [...row.querySelectorAll('span')];
    const titleSpan = spans.find((el) => el.textContent === rowTitle)!;
    const metaSpan = spans.find((el) => el.textContent?.includes('msg'))!;
    const modelSpan = spans.find(
      (el) => el.title === el.textContent && el.textContent!.length > 10,
    )!;
    const titleRect = titleSpan.getBoundingClientRect();
    const metaRect = metaSpan.getBoundingClientRect();
    const modelRect = modelSpan.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(modelSpan);
    const textRect = range.getBoundingClientRect();
    const deleteButton = row.parentElement!.querySelector<HTMLButtonElement>(
      'button[aria-label^="Delete "]',
    )!;
    return {
      titleCenterY: (titleRect.top + titleRect.bottom) / 2,
      metaCenterY: (metaRect.top + metaRect.bottom) / 2,
      metaText: metaSpan.textContent ?? '',
      modelTop: modelRect.top,
      titleBottom: titleRect.bottom,
      modelHeight: modelRect.height,
      modelScrollWidth: modelSpan.scrollWidth,
      modelClientWidth: modelSpan.clientWidth,
      modelTitle: modelSpan.title || null,
      modelTextRight: textRect.right,
      metaTextRight: metaRect.right,
      deleteLeft: deleteButton.getBoundingClientRect().left,
    };
  }, title);
}

test.afterAll(async ({ request }) => {
  for (const id of createdSessionIds) {
    await request.delete(`/api/sessions/${id}`).catch(() => undefined);
  }
});

test('desktop row: time/count beside title, full long model on its own line', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const title = await importSession(page, request);
  const row = page.locator('aside button', { hasText: title }).first();
  await expect(row).toBeVisible();

  // Reveal the delete button the way a mouse user would.
  await row.hover();
  const geometry = await measureRow(page, title);

  expect(geometry.metaText).toContain('3 msg');
  expect(Math.abs(geometry.titleCenterY - geometry.metaCenterY)).toBeLessThanOrEqual(2);
  expect(geometry.modelTop).toBeGreaterThanOrEqual(geometry.titleBottom);
  expect(geometry.modelHeight).toBeLessThanOrEqual(16);
  expect(geometry.modelTitle).toBe(LONG_MODEL);
  expect(geometry.modelScrollWidth).toBeLessThanOrEqual(geometry.modelClientWidth + 1);
  expect(geometry.modelTextRight).toBeLessThanOrEqual(geometry.deleteLeft + 1);
  expect(geometry.metaTextRight).toBeLessThanOrEqual(geometry.deleteLeft + 1);
});

test('narrow drawer row: model stays one line with full tooltip', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const title = await importSession(page, request);
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  const drawerRow = page
    .getByRole('dialog', { name: 'Sessions' })
    .locator('aside button', { hasText: title })
    .first();
  await expect(drawerRow).toBeVisible();

  const geometry = await measureRow(page, title);
  expect(geometry.metaText).toContain('3 msg');
  expect(Math.abs(geometry.titleCenterY - geometry.metaCenterY)).toBeLessThanOrEqual(2);
  expect(geometry.modelTop).toBeGreaterThanOrEqual(geometry.titleBottom);
  expect(geometry.modelHeight).toBeLessThanOrEqual(16);
  expect(geometry.modelTitle).toBe(LONG_MODEL);
});
