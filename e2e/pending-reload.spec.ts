import { expect, test, type Page, type Route } from '@playwright/test';
import { clickNewSession } from './new-session';

type SSEEvent = Record<string, unknown>;

function toSse(events: SSEEvent[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
}

interface CreatedSession {
  id: string;
  title: string;
}

const createdSessionIds: string[] = [];
const INTERACTION_ID = 'int-reload-q1';

async function createNamedSession(
  page: Page,
  request: { post(url: string, init: { data: unknown }): Promise<{ json(): Promise<unknown> }> },
  title: string,
): Promise<CreatedSession> {
  const res = await request.post('/api/sessions', { data: { title } });
  const body = (await res.json()) as { session: CreatedSession };
  createdSessionIds.push(body.session.id);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator(`button:has-text("${title}")`).first().click();
  await expect(page.locator('header p').first()).toHaveText(title);
  await expect(page.locator('[data-testid="composer-input"]')).toBeVisible();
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

test('rehydrates a pending question after reload and answers it', async ({ page, request }) => {
  const session = await createNamedSession(page, request, 'Pending reload check');
  const messageId = 'assistant-reload';
  const callId = 'call-reload-1';
  const instanceId = 'row-reload-1';
  const now = new Date().toISOString();
  const toolRecord = {
    id: callId,
    toolCallInstanceId: instanceId,
    messageId,
    tool: 'ask_user',
    args: { question: 'Which colour?', options: ['red', 'blue'] },
    status: 'waiting',
    result: null,
    data: null,
    durationMs: null,
    createdAt: now,
    updatedAt: now,
  };
  const baseMessages = [
    {
      id: 'user-r',
      sessionId: session.id,
      role: 'user',
      content: 'ask me after reload',
      meta: {},
      createdAt: now,
      toolCalls: [],
    },
    {
      id: messageId,
      sessionId: session.id,
      role: 'assistant',
      content: '',
      meta: {},
      createdAt: now,
      toolCalls: [toolRecord],
    },
  ];
  let detailStatus = 'idle';
  let pendingPayload: Record<string, unknown> = { approvals: [], questions: [] };
  await page.route(`**/api/sessions/${session.id}`, (route: Route) =>
    route.fulfill({
      status: 200,
      json: {
        session: {
          ...session,
          title: 'Pending reload check',
          status: detailStatus,
          messageCount: 2,
          messages: baseMessages,
        },
        pending: pendingPayload,
      },
    }),
  );
  await page.route(`**/api/sessions/${session.id}/messages`, (route: Route) =>
    route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: toSse([
        {
          type: 'run_started',
          runId: 'run-reload',
          sessionId: session.id,
          model: 'glm-4-plus',
          permissionMode: 'auto',
        },
        { type: 'assistant_start', messageId, turn: 1 },
        {
          type: 'assistant_end',
          messageId,
          content: '',
          toolCalls: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        },
        {
          type: 'tool_call',
          callId,
          toolCallInstanceId: instanceId,
          messageId,
          tool: 'ask_user',
          args: { question: 'Which colour?', options: ['red', 'blue'] },
          risk: 'interactive',
        },
        {
          type: 'question',
          callId,
          interactionId: INTERACTION_ID,
          toolCallInstanceId: instanceId,
          question: 'Which colour?',
          options: ['red', 'blue'],
        },
      ]),
    }),
  );
  let answerBody: Record<string, unknown> | undefined;
  await page.route('**/api/questions', async (route: Route) => {
    answerBody = route.request().postDataJSON() as Record<string, unknown>;
    pendingPayload = { approvals: [], questions: [] };
    await route.fulfill({ status: 200, json: { ok: true } });
  });

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('ask me after reload');
  await composer.press('Enter');
  await expect(page.getByText('Question for you')).toBeVisible({ timeout: 15_000 });

  // The server now reports the same pending question on detail/polling.
  detailStatus = 'running';
  pendingPayload = {
    approvals: [],
    questions: [
      {
        callId,
        interactionId: INTERACTION_ID,
        toolCallInstanceId: instanceId,
        question: 'Which colour?',
        options: ['red', 'blue'],
        createdAt: now,
      },
    ],
  };
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator('button:has-text("Pending reload check")').first().click();
  await expect(page.getByText('Question for you')).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: 'blue', exact: true }).click();
  await expect
    .poll(() => answerBody)
    .toMatchObject({
      sessionId: session.id,
      callId,
      interactionId: INTERACTION_ID,
      answer: 'blue',
    });
  // The submission carries the provider call id, never the durable row id.
  expect(answerBody?.callId).toBe('call-reload-1');
  expect(answerBody?.callId).not.toBe(instanceId);
  expect(answerBody?.interactionId).toBe(INTERACTION_ID);
  await expect(page.getByText('Question for you')).not.toBeVisible({ timeout: 15_000 });
});

test('switching away and back during a run rehydrates the pending question without aborting', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const abortRequests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/abort')) abortRequests.push(req.url());
  });
  const session = await createNamedSession(page, request, 'Switch away A');
  const otherRes = await request.post('/api/sessions', { data: { title: 'Switch away B' } });
  const other = (await otherRes.json()) as { session: CreatedSession };
  createdSessionIds.push(other.session.id);
  const messageId = 'assistant-switch';
  const callId = 'call-switch-1';
  const now = new Date().toISOString();
  const toolRecord = {
    id: callId,
    toolCallInstanceId: callId,
    messageId,
    tool: 'ask_user',
    args: { question: 'Which colour?', options: ['red', 'blue'] },
    status: 'waiting',
    result: null,
    data: null,
    durationMs: null,
    createdAt: now,
    updatedAt: now,
  };
  const baseMessages = [
    {
      id: 'user-s',
      sessionId: session.id,
      role: 'user',
      content: 'ask during switch',
      meta: {},
      createdAt: now,
      toolCalls: [],
    },
    {
      id: messageId,
      sessionId: session.id,
      role: 'assistant',
      content: '',
      meta: {},
      createdAt: now,
      toolCalls: [toolRecord],
    },
  ];
  const realSession = (
    (await (await request.get(`/api/sessions/${session.id}`)).json()) as {
      session: Record<string, unknown>;
    }
  ).session;
  let detailStatus = 'idle';
  let pendingPayload: Record<string, unknown> = { approvals: [], questions: [] };

  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator('button:has-text("Switch away A")').first().click();
  await expect(page.locator('header p').first()).toHaveText('Switch away A');
  await page.route(`**/api/sessions/${session.id}`, (route: Route) =>
    route.fulfill({
      status: 200,
      json: {
        session: {
          ...realSession,
          status: detailStatus,
          messageCount: 2,
          messages: baseMessages,
        },
        pending: pendingPayload,
      },
    }),
  );
  await page.route(`**/api/sessions/${session.id}/messages`, (route: Route) =>
    route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: toSse([
        {
          type: 'run_started',
          runId: 'run-switch',
          sessionId: session.id,
          model: 'glm-4-plus',
          permissionMode: 'auto',
        },
        { type: 'assistant_start', messageId, turn: 1 },
        {
          type: 'assistant_end',
          messageId,
          content: '',
          toolCalls: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        },
        {
          type: 'tool_call',
          callId,
          toolCallInstanceId: callId,
          messageId,
          tool: 'ask_user',
          args: { question: 'Which colour?', options: ['red', 'blue'] },
          risk: 'interactive',
        },
        {
          type: 'question',
          callId,
          interactionId: INTERACTION_ID,
          toolCallInstanceId: callId,
          question: 'Which colour?',
          options: ['red', 'blue'],
        },
      ]),
    }),
  );
  let answerBody: Record<string, unknown> | undefined;
  await page.route('**/api/questions', async (route: Route) => {
    answerBody = route.request().postDataJSON() as Record<string, unknown>;
    pendingPayload = { approvals: [], questions: [] };
    await route.fulfill({ status: 200, json: { ok: true } });
  });

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('ask during switch');
  await composer.press('Enter');
  await expect(page.getByText('Question for you')).toBeVisible({ timeout: 15_000 });

  // The run is still alive server-side with the same pending question.
  detailStatus = 'running';
  pendingPayload = {
    approvals: [],
    questions: [
      {
        callId,
        interactionId: INTERACTION_ID,
        toolCallInstanceId: callId,
        question: 'Which colour?',
        options: ['red', 'blue'],
        createdAt: now,
      },
    ],
  };

  // Switch away mid-run: only this client detaches.
  await page.locator('button:has-text("Switch away B")').first().click();
  await expect(page.locator('header p').first()).toHaveText('Switch away B', {
    timeout: 15_000,
  });
  await expect(page.getByText('Question for you')).not.toBeVisible({ timeout: 15_000 });

  // Switch back: detail plus polling rehydrate the pending question.
  await page.locator('button:has-text("Switch away A")').first().click();
  await expect(page.getByText('Question for you')).toBeVisible({ timeout: 15_000 });

  // New session during the run also detaches rather than aborting.
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await clickNewSession(page);
  const createdBody = (await (await createdResponse).json()) as { session: CreatedSession };
  createdSessionIds.push(createdBody.session.id);
  await expect(page.locator('header')).toContainText('New session', { timeout: 15_000 });
  await expect(page.getByText('Question for you')).not.toBeVisible({ timeout: 15_000 });
  expect(abortRequests).toEqual([]);

  await page.locator('button:has-text("Switch away A")').first().click();
  await expect(page.getByText('Question for you')).toBeVisible({ timeout: 15_000 });
  expect(abortRequests).toEqual([]);

  await page.getByRole('button', { name: 'blue', exact: true }).click();
  await expect
    .poll(() => answerBody)
    .toMatchObject({
      sessionId: session.id,
      callId,
      interactionId: INTERACTION_ID,
      answer: 'blue',
    });
  await expect(page.getByText('Question for you')).not.toBeVisible({ timeout: 15_000 });
});
