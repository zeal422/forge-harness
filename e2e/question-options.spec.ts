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

function mockSessionDetail(page: Page, sessionId: string, detail: Record<string, unknown>): void {
  void page.route(`**/api/sessions/${sessionId}`, (route: Route) =>
    route.fulfill({ status: 200, json: { session: detail } }),
  );
}

function mockMessagesStream(page: Page, sessionId: string, events: SSEEvent[]): void {
  void page.route(`**/api/sessions/${sessionId}/messages`, (route: Route) =>
    route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: toSse(events),
    }),
  );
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

async function askViaComposer(page: Page): Promise<void> {
  await page.locator('[data-testid="composer-input"]').fill('ask me');
  await page.locator('[data-testid="composer-input"]').press('Enter');
  await expect(page.getByText('Question for you')).toBeVisible({ timeout: 15_000 });
}

test('posts the stable optionId for a colliding redacted label', async ({ page }) => {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-q-ids';
  const callId = 'call-ask-ids';
  mockSessionDetail(page, session.id, {
    ...session,
    status: 'idle',
    messages: [
      {
        id: 'user-x',
        sessionId: session.id,
        role: 'user',
        content: 'ask me',
        meta: {},
        createdAt: new Date().toISOString(),
        toolCalls: [],
      },
      {
        id: messageId,
        sessionId: session.id,
        role: 'assistant',
        content: 'agent message',
        meta: {},
        createdAt: new Date().toISOString(),
        toolCalls: [
          {
            id: callId,
            toolCallInstanceId: callId,
            messageId,
            tool: 'ask_user',
            args: { question: 'Which colour?', options: ['[redacted]', '[redacted]'] },
            status: 'waiting',
            result: null,
            data: null,
            durationMs: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      },
    ],
  });
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: 'run-ids',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'auto',
    },
    { type: 'assistant_start', messageId, turn: 1 },
    { type: 'assistant_end', messageId, content: '', toolCalls: [], usage: RUN_STATS.usage },
    {
      type: 'tool_call',
      callId,
      toolCallInstanceId: callId,
      messageId,
      tool: 'ask_user',
      args: { question: 'Which colour?', options: ['[redacted]', '[redacted]'] },
      risk: 'interactive',
    },
    {
      type: 'question',
      callId,
      interactionId: 'int-q',
      toolCallInstanceId: callId,
      question: 'Which colour?',
      options: ['[redacted]', '[redacted]'],
      optionIds: ['oid-first', 'oid-second'],
    },
  ]);
  await page.route('**/api/questions', (route: Route) =>
    route.fulfill({ status: 200, json: { ok: true } }),
  );
  const answers = page.waitForResponse(
    (response) =>
      response.url().includes('/api/questions') && response.request().method() === 'POST',
  );
  await askViaComposer(page);
  await page.locator('button', { hasText: '[redacted]' }).nth(1).click();
  const answerResponse = await answers;
  expect(answerResponse.status()).toBe(200);
  expect(answerResponse.request().postDataJSON()).toEqual({
    callId,
    interactionId: 'int-q',
    sessionId: session.id,
    answer: '[redacted]',
    optionId: 'oid-second',
  });
});

test('submits without an optionId when the question carries none', async ({ page }) => {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-q-noid';
  const callId = 'call-ask-noid';
  mockSessionDetail(page, session.id, {
    ...session,
    status: 'idle',
    messages: [
      {
        id: 'user-y',
        sessionId: session.id,
        role: 'user',
        content: 'ask me',
        meta: {},
        createdAt: new Date().toISOString(),
        toolCalls: [],
      },
      {
        id: messageId,
        sessionId: session.id,
        role: 'assistant',
        content: 'agent message',
        meta: {},
        createdAt: new Date().toISOString(),
        toolCalls: [
          {
            id: callId,
            toolCallInstanceId: callId,
            messageId,
            tool: 'ask_user',
            args: { question: 'Which colour?', options: ['red', 'blue'] },
            status: 'waiting',
            result: null,
            data: null,
            durationMs: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      },
    ],
  });
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: 'run-noid',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'auto',
    },
    { type: 'assistant_start', messageId, turn: 1 },
    { type: 'assistant_end', messageId, content: '', toolCalls: [], usage: RUN_STATS.usage },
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
      interactionId: 'int-q',
      toolCallInstanceId: callId,
      question: 'Which colour?',
      options: ['red', 'blue'],
    },
  ]);
  await page.route('**/api/questions', (route: Route) =>
    route.fulfill({ status: 200, json: { ok: true } }),
  );
  const answers = page.waitForResponse(
    (response) =>
      response.url().includes('/api/questions') && response.request().method() === 'POST',
  );
  await askViaComposer(page);
  await page.getByRole('button', { name: 'red', exact: true }).click();
  const answerResponse = await answers;
  expect(answerResponse.status()).toBe(200);
  expect(answerResponse.request().postDataJSON()).toEqual({
    callId,
    interactionId: 'int-q',
    sessionId: session.id,
    answer: 'red',
  });
});
