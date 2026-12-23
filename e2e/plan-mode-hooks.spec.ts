import { expect, test, type Page, type Route } from '@playwright/test';
import { clickNewSession } from './new-session';

type SSEEvent = Record<string, unknown>;

function toSse(events: SSEEvent[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
}

const RUN_STATS = {
  usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  toolCalls: 0,
  turns: 1,
  durationMs: 12,
};

interface CreatedSession {
  id: string;
  title: string;
}

const createdSessionIds: string[] = [];

async function createSessionViaUi(page: Page): Promise<CreatedSession> {
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await clickNewSession(page);
  const body = (await (await createdResponse).json()) as { session: CreatedSession };
  createdSessionIds.push(body.session.id);
  return body.session;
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

// The e2e harness mocks SSE routes with no scripted-provider seam, so this
// pins the user-visible warning half of plan-mode hook suppression; actual
// suppression is pinned by the startSessionRun integration tests.
test('shows the skipped-hooks warning toast for a plan-mode run', async ({ page }) => {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-plan';
  const events: SSEEvent[] = [
    {
      type: 'run_started',
      runId: 'run-plan',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'plan',
    },
    {
      type: 'config_warning',
      messages: [
        'forge.json setup commands, MCP servers, and HTTP hooks are skipped in plan mode.',
      ],
    },
    { type: 'assistant_start', messageId, turn: 1 },
    { type: 'text_delta', messageId, delta: 'done' },
    { type: 'assistant_end', messageId, content: 'done', toolCalls: [], usage: RUN_STATS.usage },
    {
      type: 'run_completed',
      status: 'completed',
      stats: RUN_STATS,
    },
  ];
  void page.route(`**/api/sessions/${session.id}`, (route: Route) =>
    route.fulfill({
      status: 200,
      json: {
        session: {
          ...session,
          permissionMode: 'plan',
          status: 'idle',
          messages: [],
        },
      },
    }),
  );
  void page.route(`**/api/sessions/${session.id}/messages`, (route: Route) =>
    route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: toSse(events),
    }),
  );
  await page.locator('[data-testid="composer-input"]').fill('plan run');
  await page.locator('[data-testid="composer-input"]').press('Enter');
  await expect(page.getByText(/HTTP hooks are skipped in plan mode/)).toBeVisible({
    timeout: 15_000,
  });
});
