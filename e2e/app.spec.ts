import { expect, test, type Page, type Route } from '@playwright/test';
import { clickNewSession } from './new-session';

type SSEEvent = Record<string, unknown>;

function toSse(events: SSEEvent[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
}

const RUN_DONE = {
  type: 'run_completed',
  status: 'completed',
  stats: {
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    toolCalls: 0,
    turns: 1,
    durationMs: 12,
  },
};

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
/** Sessions this suite created on the server, deleted again in afterAll. */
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

function mockSessionList(page: Page, sessions: Array<Record<string, unknown>>): void {
  void page.route('**/api/sessions', (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 200, json: { sessions } });
  });
}
test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
});
test.afterAll(async ({ request }) => {
  // The suite can run against a shared dev server (reuseExistingServer), so it
  // removes the sessions it created instead of leaving debris behind.
  for (const id of createdSessionIds) {
    await request.delete(`/api/sessions/${id}`).catch(() => undefined);
  }
});
test('renders a streamed agent run', async ({ page }) => {
  const session = await createSessionViaUi(page);
  mockSessionDetail(page, session.id, {
    ...session,
    title: 'Say hello',
    status: 'idle',
    messageCount: 2,
    messages: [
      {
        id: 'user-1',
        sessionId: session.id,
        role: 'user',
        content: 'Say hello',
        meta: {},
        createdAt: new Date().toISOString(),
        toolCalls: [],
      },
      {
        id: 'message-1',
        sessionId: session.id,
        role: 'assistant',
        content: 'Hello from the mock stream.',
        meta: { usage: RUN_STATS.usage },
        createdAt: new Date().toISOString(),
        toolCalls: [],
      },
    ],
  });
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: 'run-1',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'auto',
    },
    { type: 'turn_started', turn: 1, maxTurns: 40 },
    { type: 'assistant_start', messageId: 'message-1', turn: 1 },
    { type: 'text_delta', messageId: 'message-1', delta: 'Hello ' },
    { type: 'text_delta', messageId: 'message-1', delta: 'from the mock stream.' },
    {
      type: 'assistant_end',
      messageId: 'message-1',
      content: 'Hello from the mock stream.',
      toolCalls: [],
      usage: RUN_STATS.usage,
    },
    RUN_DONE,
  ]);
  await page.locator('[data-testid=\"composer-input\"]').fill('Say hello');
  await page.locator('[data-testid=\"composer-input\"]').press('Enter');
  await expect(page.getByText('Hello from the mock stream.')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Say hello').last()).toBeVisible();
});
test('transcript and composer span the full center pane at wide widths', async ({ page }) => {
  // At this width the pane exceeds the old centered 896px cap, so a regression is measurable.
  await page.setViewportSize({ width: 1910, height: 1000 });
  const session = await createSessionViaUi(page);
  mockSessionDetail(page, session.id, {
    ...session,
    status: 'idle',
    messages: [
      {
        id: 'user-1',
        sessionId: session.id,
        role: 'user',
        content: 'Say hello',
        meta: {},
        createdAt: new Date().toISOString(),
        toolCalls: [],
      },
      {
        id: 'message-1',
        sessionId: session.id,
        role: 'assistant',
        content: 'Hello from the mock stream.',
        meta: { usage: RUN_STATS.usage },
        createdAt: new Date().toISOString(),
        toolCalls: [],
      },
    ],
  });
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: 'run-1',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'auto',
    },
    { type: 'turn_started', turn: 1, maxTurns: 40 },
    { type: 'assistant_start', messageId: 'message-1', turn: 1 },
    {
      type: 'assistant_end',
      messageId: 'message-1',
      content: 'Hello from the mock stream.',
      toolCalls: [],
      usage: RUN_STATS.usage,
    },
    RUN_DONE,
  ]);
  await page.locator('[data-testid="composer-input"]').fill('Say hello');
  await page.locator('[data-testid="composer-input"]').press('Enter');
  await expect(page.getByText('Hello from the mock stream.')).toBeVisible({ timeout: 15_000 });
  const boxes = await page.evaluate(() => {
    const main = document.querySelector('main')!.getBoundingClientRect();
    const column = document.querySelector('[data-chat-scroll]')!.firstElementChild!;
    const transcript = column.getBoundingClientRect();
    const content = column.firstElementChild!.getBoundingClientRect();
    const input = document.querySelector('[data-testid="composer-input"]')!;
    const cardElement = input.parentElement!;
    const card = cardElement.getBoundingClientRect();
    const footerText = cardElement.nextElementSibling!.firstElementChild!.getBoundingClientRect();
    const inputBox = input.getBoundingClientRect();
    return {
      mainWidth: main.width,
      transcriptWidth: transcript.width,
      contentInset: content.left - main.left,
      cardWidth: card.width,
      cardInset: card.left - main.left,
      footerDelta: footerText.left - inputBox.left,
    };
  });
  // Full pane width minus the shared 12px side padding (and the transcript
  // scrollbar), content edges on the header line, footer on the input text edge.
  expect(boxes.mainWidth).toBeGreaterThan(1100);
  expect(boxes.transcriptWidth).toBeGreaterThan(boxes.mainWidth - 40);
  expect(boxes.cardWidth).toBeGreaterThan(boxes.mainWidth - 30);
  expect(boxes.contentInset).toBeGreaterThanOrEqual(10);
  expect(boxes.contentInset).toBeLessThanOrEqual(14);
  expect(boxes.cardInset).toBeGreaterThanOrEqual(10);
  expect(boxes.cardInset).toBeLessThanOrEqual(14);
  // Footer delta is the textarea's 16px text padding, so it is not centered.
  expect(Math.abs(boxes.footerDelta - 16)).toBeLessThanOrEqual(2);
});
test('shows workspace and run panels', async ({ page }) => {
  await expect(page.getByRole('button', { name: 'Files' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Todos' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeVisible();
  // The run tab needs a session; create one so this test does not depend on
  // whichever test happened to run before it.
  await page.getByRole('button', { name: 'New session' }).first().click();
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page.getByText('session settings')).toBeVisible({ timeout: 15_000 });
});
test('renders tool cards with diffs', async ({ page }) => {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-1';
  const callId = 'call-write-1';
  mockSessionDetail(page, session.id, {
    ...session,
    status: 'idle',
    messages: [
      {
        id: 'user-x',
        sessionId: session.id,
        role: 'user',
        content: 'create forge.txt',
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
            tool: 'write_file',
            args: { path: 'forge.txt', content: 'hello forge' },
            status: 'success',
            result: 'Created forge.txt (1 lines, 11 bytes).',
            data: {
              path: 'forge.txt',
              diff: '--- forge.txt\n+++ forge.txt\n@@ -0,0 +1 @@\n+hello forge',
            },
            durationMs: 4,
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
      runId: 'run-2',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'default',
    },
    { type: 'turn_started', turn: 1, maxTurns: 40 },
    { type: 'assistant_start', messageId, turn: 1 },
    { type: 'text_delta', messageId, delta: 'Creating the file.' },
    {
      type: 'assistant_end',
      messageId,
      content: 'Creating the file.',
      toolCalls: [],
      usage: RUN_STATS.usage,
    },
    {
      type: 'tool_call',
      callId,
      toolCallInstanceId: callId,
      messageId,
      tool: 'write_file',
      args: { path: 'forge.txt', content: 'hello forge' },
      risk: 'write',
    },
    {
      type: 'tool_result',
      callId,
      toolCallInstanceId: callId,
      tool: 'write_file',
      status: 'success',
      output: 'Created forge.txt (1 lines, 11 bytes).',
      data: {
        path: 'forge.txt',
        diff: '--- forge.txt\n+++ forge.txt\n@@ -0,0 +1 @@\n+hello forge',
      },
      durationMs: 4,
    },
    RUN_DONE,
  ]);
  await page.locator('[data-testid=\"composer-input\"]').fill('create forge.txt');
  await page.locator('[data-testid=\"composer-input\"]').press('Enter');
  await page.locator('button:has-text("Write file")').click();
  await expect(page.getByText('Created forge.txt')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('+hello forge')).toBeVisible();
  await expect(page.getByText('Arguments', { exact: true })).toBeVisible();
});
test('collects user answers for questions', async ({ page }) => {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-q';
  const callId = 'call-ask-1';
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
      runId: 'run-3',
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
  await page.locator('[data-testid=\"composer-input\"]').fill('ask me');
  await page.locator('[data-testid=\"composer-input\"]').press('Enter');
  await expect(page.getByText('Question for you')).toBeVisible({ timeout: 15_000 });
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
test('shows the todo list from todo_update events', async ({ page }) => {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-todo';
  const now = new Date().toISOString();
  const todos = [
    { id: 't1', content: 'inspect repo', status: 'completed' },
    { id: 't2', content: 'write code', status: 'in_progress' },
    { id: 't3', content: 'run tests', status: 'pending' },
  ];
  mockSessionDetail(page, session.id, {
    ...session,
    title: 'plan the work',
    status: 'completed',
    messageCount: 2,
    todos,
    messages: [
      {
        id: 'user-todo',
        sessionId: session.id,
        role: 'user',
        content: 'plan the work',
        meta: {},
        createdAt: now,
        toolCalls: [],
      },
      {
        id: messageId,
        sessionId: session.id,
        role: 'assistant',
        content: 'Planning.',
        meta: { usage: RUN_STATS.usage },
        createdAt: now,
        toolCalls: [],
      },
    ],
  });
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: 'run-4',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'auto',
    },
    { type: 'assistant_start', messageId, turn: 1 },
    {
      type: 'assistant_end',
      messageId,
      content: 'Planning.',
      toolCalls: [],
      usage: RUN_STATS.usage,
    },
    {
      type: 'todo_update',
      todos,
    },
    RUN_DONE,
  ]);
  await page.locator('[data-testid=\"composer-input\"]').fill('plan the work');
  await page.locator('[data-testid=\"composer-input\"]').press('Enter');
  await page.getByRole('button', { name: 'Todos' }).click();
  const panel = page.locator('aside').last();
  await expect(panel.getByText('inspect repo')).toBeVisible({ timeout: 15_000 });
  await expect(panel.getByText('write code')).toBeVisible();
  await expect(panel.getByText('1/3')).toBeVisible();
});
test('aborts a run from the composer', async ({ page }) => {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-abort';
  const now = new Date().toISOString();
  // When the mocked stream EOFs, the shell syncs from the detail endpoint.
  // Reflect the mid-run state so the Stop button stays visible until abort.
  mockSessionDetail(page, session.id, {
    ...session,
    title: 'long running',
    status: 'running',
    messageCount: 2,
    todos: [],
    messages: [
      {
        id: 'user-abort',
        sessionId: session.id,
        role: 'user',
        content: 'long running',
        meta: {},
        createdAt: now,
        toolCalls: [],
      },
      {
        id: messageId,
        sessionId: session.id,
        role: 'assistant',
        content: 'Working slowly…',
        meta: { usage: RUN_STATS.usage },
        createdAt: now,
        toolCalls: [],
      },
    ],
  });
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: 'run-5',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'auto',
    },
    { type: 'turn_started', turn: 1, maxTurns: 40 },
    { type: 'assistant_start', messageId, turn: 1 },
    { type: 'text_delta', messageId, delta: 'Working slowly…' },
    {
      type: 'assistant_end',
      messageId,
      content: 'Working slowly…',
      toolCalls: [],
      usage: RUN_STATS.usage,
    },
  ]);
  await page.route('**/api/sessions/*/abort', (route: Route) =>
    route.fulfill({ status: 200, json: { ok: true } }),
  );
  await page.locator('[data-testid=\"composer-input\"]').fill('long running');
  await page.locator('[data-testid=\"composer-input\"]').press('Enter');
  await expect(page.getByText('Working slowly…')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByRole('button', { name: 'Stop' })).toBeHidden({ timeout: 15_000 });
  await expect(page.locator('button[title="Send message"]')).toBeVisible();
});
test('switches sessions from the sidebar', async ({ page }) => {
  const first = await createSessionViaUi(page);
  const secondResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await clickNewSession(page);
  const second = ((await (await secondResponse).json()) as { session: CreatedSession }).session;
  createdSessionIds.push(second.id);
  mockSessionDetail(page, first.id, {
    ...first,
    title: 'First session',
    status: 'idle',
    messages: [],
  });
  mockSessionDetail(page, second.id, {
    ...second,
    title: 'Second session',
    status: 'idle',
    messages: [],
  });
  mockSessionList(page, [
    {
      ...first,
      title: 'First session',
      status: 'idle',
      messageCount: 0,
      stats: RUN_STATS,
      providerId: 'zai',
      permissionMode: 'default',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    {
      ...second,
      title: 'Second session',
      status: 'idle',
      messageCount: 0,
      stats: RUN_STATS,
      providerId: 'zai',
      permissionMode: 'default',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ]);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator('button:has-text("First session")').first().click();
  await expect(page.locator('header').getByText('First session')).toBeVisible({ timeout: 15_000 });
  await page.locator('button:has-text("Second session")').first().click();
  await expect(page.locator('header').getByText('Second session')).toBeVisible({ timeout: 15_000 });
});
test('deletes sessions after confirmation', async ({ page }) => {
  const session = await createSessionViaUi(page);
  mockSessionDetail(page, session.id, {
    ...session,
    title: 'Doomed session',
    status: 'idle',
    messages: [],
  });
  mockSessionList(page, [
    {
      ...session,
      title: 'Doomed session',
      status: 'idle',
      model: 'glm-4-plus',
      providerId: 'zai',
      permissionMode: 'default',
      messageCount: 0,
      stats: RUN_STATS,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ]);
  await page.route(`**/api/sessions/${session.id}`, (route: Route) => {
    if (route.request().method() === 'DELETE') {
      return route.fulfill({ status: 200, json: { ok: true, deleted: true } });
    }
    return route.fallback();
  });
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator('button:has-text("Doomed session")').first().click();
  await expect(page.locator('header').getByText('Doomed session')).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator(`button[aria-label="Delete Doomed session"]`).click();
  await expect(page.locator('header').getByText('Doomed session')).toBeHidden({ timeout: 15_000 });
});
test('exports the transcript', async ({ page }) => {
  const session = await createSessionViaUi(page);
  mockSessionDetail(page, session.id, {
    ...session,
    title: 'Exported session',
    status: 'idle',
    messages: [],
  });
  mockSessionList(page, [
    {
      ...session,
      title: 'Exported session',
      status: 'idle',
      messageCount: 0,
      stats: RUN_STATS,
      providerId: 'zai',
      permissionMode: 'default',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ]);
  await page.reload();
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator('button:has-text("Exported session")').first().click();
  await page.getByRole('button', { name: 'Run' }).click();
  const exportLink = page.locator('a:has-text("Export")');
  await expect(exportLink).toBeVisible({ timeout: 15_000 });
  const href = await exportLink.getAttribute('href');
  expect(href).toBe(`/api/sessions/${session.id}/export`);
});
test('opens Settings providers with the preset catalog', async ({ page }) => {
  await page.route('**/api/providers', (route: Route) =>
    route.fulfill({
      status: 200,
      json: {
        providers: [
          {
            id: 'zai',
            label: 'Z.AI',
            kind: 'openai-compatible',
            docsUrl: 'https://docs.z.ai/',
            models: [{ id: 'glm-4-plus', label: 'GLM-4 Plus' }],
            defaultModel: 'glm-4-plus',
            authMethods: ['api-key'],
            requiresAuth: true,
            oauthAvailable: false,
            credential: {
              providerId: 'zai',
              kind: 'api-key',
              source: 'environment',
              preview: 'zai-…-key',
              label: 'ZAI_API_KEY',
              expiresAt: null,
              updatedAt: null,
            },
          },
          {
            id: 'deepseek',
            label: 'DeepSeek',
            kind: 'openai-compatible',
            docsUrl: 'https://api-docs.deepseek.com/',
            models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }],
            defaultModel: 'deepseek-chat',
            authMethods: ['api-key'],
            requiresAuth: true,
            oauthAvailable: false,
            credential: {
              providerId: 'deepseek',
              kind: 'api-key',
              source: 'none',
              preview: null,
              label: null,
              expiresAt: null,
              updatedAt: null,
            },
          },
        ],
      },
    }),
  );
  await page.locator('button:has-text("Settings")').first().click();
  await expect(page.getByText('byok api keys · oauth · local runtimes')).toBeVisible({
    timeout: 15_000,
  });
  const modal = page.locator('div.fixed').filter({ hasText: 'byok api keys' });
  await expect(modal.getByRole('button', { name: /Z\.AI/ }).first()).toBeVisible();
  await modal
    .getByRole('button', { name: /DeepSeek/ })
    .first()
    .click();
  // The docs URL "api-docs.deepseek.com/" also contains "deepseek"; anchor on
  // the provider name paragraph which starts with the label.
  await expect(modal.locator('p', { hasText: /^DeepSeek/ })).toBeVisible();
  await expect(modal.locator('span:text-is("not connected")').first()).toBeVisible();
  // The full-screen overlay close button is covered by the centered panel at
  // its middle; the header icon button is the reliably clickable affordance.
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByText('byok api keys · oauth · local runtimes')).toBeHidden();
});
test('uses the accent colour for dropdown selections', async ({ page }) => {
  await createSessionViaUi(page);
  await page.locator('button[aria-label$="Provider"]:visible').click();
  await page.getByRole('option', { name: 'DeepSeek' }).click();
  await page.locator('button[aria-label$="Model"]').click();
  await page.getByRole('option', { name: 'DeepSeek Chat' }).click();
  await page.locator('button[aria-label$="Model"]').click();
  const selected = page.getByRole('option', { name: 'DeepSeek Chat', selected: true });
  await expect(selected).toBeVisible();
  // The accent lime #c6f24e renders as rgb(198, 242, 78). toHaveCSS retries
  // until the paint lands; a one-shot getComputedStyle read raced the render
  // and intermittently saw the pre-paint background.
  await expect(selected).toHaveCSS('background-color', 'rgb(198, 242, 78)');
  await page.keyboard.press('Escape');
});

test('a stream lost after run_started rejoins the live run instead of freezing in error', async ({
  page,
}) => {
  const session = await createSessionViaUi(page);
  const base = {
    sessionId: session.id,
    meta: {},
    createdAt: new Date().toISOString(),
    toolCalls: [],
  };
  const userMessage = { id: 'user-1', role: 'user', content: 'keep going', ...base };
  const assistantMessage = {
    id: 'message-1',
    role: 'assistant',
    content: 'Done from the recovered run.',
    ...base,
  };
  let serverRunning = true;
  let detailCalls = 0;
  await page.route(`**/api/sessions/${session.id}`, (route: Route) => {
    detailCalls += 1;
    return route.fulfill({
      status: 200,
      json: {
        session: {
          ...session,
          title: 'Recovered run',
          status: serverRunning ? 'running' : 'idle',
          messageCount: serverRunning ? 1 : 2,
          messages: serverRunning ? [userMessage] : [userMessage, assistantMessage],
        },
      },
    });
  });
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: 'run-1',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'auto',
    },
    { type: 'error', message: 'stream lost', fatal: true },
  ]);

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('keep going');
  await composer.press('Enter');
  // The resync observes the still-running server run first; only then
  // does the server finish, and polling/watch must converge the UI.
  await expect.poll(() => detailCalls).toBeGreaterThanOrEqual(1);
  serverRunning = false;
  await expect(page.getByText('Done from the recovered run.')).toBeVisible({ timeout: 15_000 });
  // No non-empty alert remains (the hidden route announcer is exempt).
  await expect
    .poll(async () => {
      const texts = await page
        .locator('[role="alert"]')
        .evaluateAll((els) => els.map((el) => el.textContent?.trim() ?? ''));
      return texts.filter(Boolean);
    })
    .toEqual([]);
  await expect(composer).toHaveValue('');
});
