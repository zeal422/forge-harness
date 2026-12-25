import { expect, test, type Page, type Route } from '@playwright/test';

async function importSession(
  request: {
    post: (
      url: string,
      init: { data: unknown },
    ) => Promise<{ ok(): boolean; json(): Promise<unknown> }>;
  },
  title: string,
): Promise<string> {
  const imported = await request.post('/api/sessions/import', {
    data: {
      format: 'forge-session',
      version: 1,
      session: { title, model: 'llama3.1', providerId: 'ollama' },
      messages: [{ role: 'user', content: 'hello there' }],
      todos: [],
    },
  });
  expect(imported.ok()).toBeTruthy();
  const body = (await imported.json()) as { session: { id: string } };
  return body.session.id;
}

async function openSession(page: Page, title: string): Promise<void> {
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(title);
  await expect(page.locator('[data-testid="composer-input"]')).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
});

test('warns instead of claiming success when compaction used the fallback note', async ({
  page,
  request,
}) => {
  await importSession(request, 'Fallback compaction feedback');
  await openSession(page, 'Fallback compaction feedback');
  await page.route('**/api/sessions/*/compact', (route: Route) =>
    route.fulfill({
      status: 200,
      json: {
        ok: true,
        reason: 'compacted',
        droppedMessages: 3,
        droppedToolCalls: 1,
        charsBefore: 5000,
        charsAfter: 1000,
        overBudget: false,
        maxChars: 160_000,
        summary:
          'Older context omitted (3 messages, ~4k chars). Ask the user if earlier details are needed.',
        summarySource: 'fallback',
      },
    }),
  );
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('/compact');
  await composer.press('Enter');
  await expect(
    page.getByText(
      'Compaction used a fallback note: the summarizer failed or produced no usable summary text, so older messages were replaced with a generic note.',
    ),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/Compacted: dropped/)).toHaveCount(0);
});

test('shows the normal success toast for a model summary', async ({ page, request }) => {
  await importSession(request, 'Model compaction feedback');
  await openSession(page, 'Model compaction feedback');
  await page.route('**/api/sessions/*/compact', (route: Route) =>
    route.fulfill({
      status: 200,
      json: {
        ok: true,
        reason: 'compacted',
        droppedMessages: 3,
        droppedToolCalls: 1,
        charsBefore: 5000,
        charsAfter: 1000,
        overBudget: false,
        maxChars: 160_000,
        summary: 'summary',
        summarySource: 'model',
      },
    }),
  );
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('/compact');
  await composer.press('Enter');
  await expect(
    page.getByText('Compacted: dropped 3 messages and 1 tool results, 4k chars of context freed.'),
  ).toBeVisible({ timeout: 15_000 });
});

test('shows a single not-shown suffix on a truncated diff', async ({ page, request }) => {
  const diff = [
    '--- a/big.txt',
    '+++ b/big.txt',
    ...Array.from({ length: 505 }, (_, i) => `+line ${i + 1}`),
  ].join('\n');
  const imported = await request.post('/api/sessions/import', {
    data: {
      format: 'forge-session',
      version: 1,
      session: { title: 'Truncated diff check', model: 'llama3.1', providerId: 'ollama' },
      messages: [
        { role: 'user', content: 'make the big edit' },
        {
          role: 'assistant',
          content: 'edit applied',
          toolCalls: [
            {
              tool: 'edit_file',
              args: { path: 'big.txt', oldString: 'a', newString: 'b' },
              status: 'success',
              result: 'ok',
              data: { diff },
            },
          ],
        },
      ],
      todos: [],
    },
  });
  expect(imported.ok()).toBeTruthy();
  await openSession(page, 'Truncated diff check');
  await page
    .getByRole('button', { name: /edit_file|Edit file/ })
    .first()
    .click();
  await expect(
    page.getByText('Diff truncated at 500 lines. 7 more lines not shown.', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/not shown\. not shown\./)).toHaveCount(0);
});
