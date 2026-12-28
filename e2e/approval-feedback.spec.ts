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

const INTERACTION_ID = 'int-approval-1';

async function setupApproval(page: Page, handler: (route: Route) => Promise<void>) {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-a';
  const callId = 'call-write-2';
  const now = new Date().toISOString();
  mockSessionDetail(page, session.id, {
    ...session,
    status: 'idle',
    messages: [
      {
        id: 'user-x',
        sessionId: session.id,
        role: 'user',
        content: 'run the tests',
        meta: {},
        createdAt: now,
        toolCalls: [],
      },
      {
        id: messageId,
        sessionId: session.id,
        role: 'assistant',
        content: 'agent message',
        meta: {},
        createdAt: now,
        toolCalls: [
          {
            id: callId,
            toolCallInstanceId: callId,
            messageId,
            tool: 'bash',
            args: { command: 'npm test' },
            status: 'awaiting_approval',
            result: null,
            data: null,
            durationMs: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ],
  });
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: 'run-6',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'default',
    },
    { type: 'assistant_start', messageId, turn: 1 },
    {
      type: 'assistant_end',
      messageId,
      content: 'Needs approval.',
      toolCalls: [],
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    },
    {
      type: 'tool_call',
      callId,
      toolCallInstanceId: callId,
      messageId,
      tool: 'bash',
      args: { command: 'npm test' },
      risk: 'execute',
    },
    {
      type: 'approval_required',
      callId,
      interactionId: INTERACTION_ID,
      toolCallInstanceId: callId,
      tool: 'bash',
      args: { command: 'npm test' },
      reason: 'bash runs shell commands and needs approval in default mode.',
    },
  ]);
  await page.route('**/api/approvals', handler);
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('run the tests');
  await composer.press('Enter');
  await expect(page.getByText('Approval required')).toBeVisible({ timeout: 15_000 });
  return { session, callId };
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

test('collects approvals for tool calls and confirms the saved rule', async ({ page }) => {
  const { session, callId } = await setupApproval(page, async (route) => {
    await route.fulfill({
      status: 200,
      json: { ok: true, savedRule: 'bash(npm test*)', ruleSaved: true },
    });
  });
  const approvals = page.waitForResponse(
    (response) =>
      response.url().includes('/api/approvals') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Always allow and remember' }).click();
  const approvalResponse = await approvals;
  expect(approvalResponse.status()).toBe(200);
  expect(approvalResponse.request().postDataJSON()).toEqual({
    sessionId: session.id,
    callId,
    interactionId: INTERACTION_ID,
    decision: 'allow',
    always: true,
  });
  await expect(page.getByText('Rule saved: bash(npm test*)')).toBeVisible({ timeout: 15_000 });
});

test('says a saved rule takes effect once the workspace is trusted when inactive', async ({
  page,
}) => {
  await setupApproval(page, async (route) => {
    await route.fulfill({
      status: 200,
      json: { ok: true, savedRule: 'bash(npm test*)', ruleSaved: true, ruleActive: false },
    });
  });
  await page.getByRole('button', { name: 'Always allow and remember' }).click();
  await expect(
    page.getByText('Rule saved: bash(npm test*) (takes effect once this workspace is trusted)'),
  ).toBeVisible({ timeout: 15_000 });
});

test('confirms a saved rule without a display string generically', async ({ page }) => {
  await setupApproval(page, async (route) => {
    await route.fulfill({ status: 200, json: { ok: true, savedRule: null, ruleSaved: true } });
  });
  await page.getByRole('button', { name: 'Always allow and remember' }).click();
  await expect(page.getByText('Rule saved.', { exact: true })).toBeVisible({ timeout: 15_000 });
});

test('warns when an always-allow approval resolves but the rule fails to save', async ({
  page,
}) => {
  await setupApproval(page, async (route) => {
    await route.fulfill({ status: 200, json: { ok: true, savedRule: null, ruleSaved: false } });
  });
  await page.getByRole('button', { name: 'Always allow and remember' }).click();
  await expect(
    page.getByText('Approval allowed, but the always-allow rule could not be saved.'),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Approval required')).not.toBeVisible();
});

test('shows no saved-rule confirmation for allow-once', async ({ page }) => {
  await setupApproval(page, async (route) => {
    await route.fulfill({ status: 200, json: { ok: true, savedRule: null, ruleSaved: false } });
  });
  await page.getByRole('button', { name: 'Allow once' }).click();
  await expect(page.getByText('Approval required')).not.toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/Rule saved/)).toHaveCount(0);
});

test('keeps the card on a malformed approvals response', async ({ page }) => {
  await setupApproval(page, async (route) => {
    await route.fulfill({ status: 200, json: { ok: true } });
  });
  await page.getByRole('button', { name: 'Allow once' }).click();
  await expect(page.getByText('malformed')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Approval required')).toBeVisible();
});

test('keeps the card on a failed approvals POST', async ({ page }) => {
  await setupApproval(page, async (route) => {
    await route.fulfill({ status: 500, json: { error: 'store unavailable' } });
  });
  await page.getByRole('button', { name: 'Allow once' }).click();
  await expect(page.getByText('store unavailable')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Approval required')).toBeVisible();
});

test('clears the card on a definitive interaction-not-found', async ({ page }) => {
  await setupApproval(page, async (route) => {
    await route.fulfill({
      status: 404,
      json: { error: 'No pending approval matches this call.', code: 'interaction-not-found' },
    });
  });
  await page.getByRole('button', { name: 'Allow once' }).click();
  await expect(page.getByText('No pending approval matches this call.')).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByText('Approval required')).not.toBeVisible({ timeout: 15_000 });
});

test('keeps the card on a Vercel-ambiguous 404', async ({ page }) => {
  await setupApproval(page, async (route) => {
    await route.fulfill({
      status: 404,
      json: {
        error: 'No pending approval matches this call. It may be pending on another instance.',
        code: 'interaction-instance-ambiguous',
      },
    });
  });
  await page.getByRole('button', { name: 'Allow once' }).click();
  await expect(page.getByText(/pending on another instance/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Approval required')).toBeVisible();
});
