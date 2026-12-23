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
const SECRET = `sk-ant-${'a'.repeat(20)}`;
const STATS = {
  usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  toolCalls: 0,
  turns: 1,
  durationMs: 12,
  costUsd: 0,
};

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

const SESSION_STATS = {
  promptTokens: 10,
  completionTokens: 5,
  totalTokens: 15,
  toolCalls: 1,
  turns: 1,
  durationMs: 12,
  costUsd: 0,
};

/**
 * Final GET detail for a mocked stream. The finite SSE body ends, so the
 * resync fetches this instead of the real (empty) stored session; returning
 * the stream's final state keeps the asserted transcript and cards stable.
 */
function mockSessionDetail(
  page: Page,
  session: CreatedSession,
  fields: {
    status: string;
    permissionMode: string;
    messages: Record<string, unknown>[];
    pendingApprovals?: Record<string, unknown>[];
  },
  options?: { gate?: Promise<void> },
): void {
  const now = new Date().toISOString();
  void page.route(`**/api/sessions/${session.id}`, async (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    // Optional gate holds the resync fetch so the streamed state can be
    // inspected before the final detail lands.
    if (options?.gate) await options.gate;
    await route.fulfill({
      status: 200,
      json: {
        session: {
          id: session.id,
          title: session.title,
          status: fields.status,
          model: 'glm-4-plus',
          providerId: 'zai',
          permissionMode: fields.permissionMode,
          createdAt: now,
          updatedAt: now,
          messageCount: fields.messages.length,
          stats: SESSION_STATS,
          systemPrompt: null,
          todos: [],
          messages: fields.messages,
        },
        pending: { approvals: fields.pendingApprovals ?? [], questions: [] },
      },
    });
  });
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

test('withholds split deltas and sanitizes the real tool card through approval', async ({
  page,
}) => {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-redact';
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: SECRET,
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'default',
    },
    { type: 'assistant_start', messageId, turn: 1 },
    { type: 'text_delta', messageId, delta: 'see https://user:pass' },
    { type: 'text_delta', messageId, delta: 'word@host done' },
    {
      type: 'assistant_end',
      messageId,
      content: 'see https://user:password@host done',
      toolCalls: [
        { id: SECRET, name: 'bash', arguments: JSON.stringify({ command: `echo ${SECRET}` }) },
      ],
      usage: STATS.usage,
    },
    {
      type: 'tool_call',
      callId: SECRET,
      toolCallInstanceId: 'inst-1',
      messageId,
      tool: 'bash',
      args: { command: `echo ${SECRET}` },
      risk: 'execute',
    },
    {
      type: 'approval_required',
      callId: SECRET,
      interactionId: 'int-1',
      toolCallInstanceId: 'inst-1',
      tool: 'bash',
      args: { command: `echo ${SECRET}` },
      reason: `needs approval ${SECRET}`,
    },
  ]);
  const now = new Date().toISOString();
  // Hold resync detail until streamed assertions complete, so a detail
  // fetch cannot replace streamed state before they run.
  let releaseDetail!: () => void;
  const detailGate = new Promise<void>((resolve) => {
    releaseDetail = resolve;
  });
  mockSessionDetail(
    page,
    session,
    {
      status: 'running',
      permissionMode: 'default',
      messages: [
        {
          id: 'user-1',
          sessionId: session.id,
          role: 'user',
          content: 'run a thing',
          meta: {},
          createdAt: now,
          toolCalls: [],
        },
        {
          id: messageId,
          sessionId: session.id,
          role: 'assistant',
          content: 'see https://user:[redacted]@host done',
          meta: {},
          createdAt: now,
          toolCalls: [
            {
              id: 'inst-1',
              toolCallInstanceId: 'inst-1',
              messageId,
              tool: 'bash',
              args: { command: 'echo [redacted]' },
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
      pendingApprovals: [
        {
          callId: SECRET,
          interactionId: 'int-1',
          toolCallInstanceId: 'inst-1',
          tool: 'bash',
          args: { command: 'echo [redacted]' },
          reason: 'needs approval [redacted]',
          createdAt: now,
        },
      ],
    },
    { gate: detailGate },
  );
  let approvalBody: Record<string, unknown> | undefined;
  await page.route('**/api/approvals', async (route: Route) => {
    approvalBody = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      json: { ok: true, savedRule: null, ruleSaved: false },
    });
  });

  // Record every rendered text snapshot so a transient partial_secret
  // render between deltas would be caught, not just the final DOM.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __forgeSeen?: string[] }).__forgeSeen = seen;
    const record = () => {
      const text = document.body?.innerText ?? '';
      if (text) seen.push(text);
    };
    new MutationObserver(record).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    record();
  });
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('run a thing');
  await composer.press('Enter');
  try {
    await expect(page.getByText('https://user:[redacted]@host done')).toBeVisible({
      timeout: 15_000,
    });
    // The real ToolCard (not an orphan form) reaches awaiting approval.
    await expect(page.getByText('Approval required')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Approval needed')).toBeVisible();
    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toContain('user:pass');
    expect(bodyText).not.toContain('user:password@');
    expect(bodyText).not.toContain(`echo ${SECRET}`);
    expect(bodyText).not.toContain(SECRET);

    const seen = await page.evaluate(
      () => (window as unknown as { __forgeSeen?: string[] }).__forgeSeen ?? [],
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.some((text) => text.includes('user:pass'))).toBe(false);
    expect(seen.some((text) => text.includes(SECRET))).toBe(false);
  } finally {
    releaseDetail();
  }

  await page.getByRole('button', { name: 'Allow once' }).click();
  await expect
    .poll(() => approvalBody)
    .toMatchObject({
      sessionId: session.id,
      callId: SECRET,
      interactionId: 'int-1',
      decision: 'allow',
    });
});

test('masks bare tails at assistant_end and terminal flush', async ({ page }) => {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-tail';
  mockMessagesStream(page, session.id, [
    {
      type: 'run_started',
      runId: 'run-2',
      sessionId: session.id,
      model: 'glm-4-plus',
      permissionMode: 'auto',
    },
    { type: 'assistant_start', messageId, turn: 1 },
    { type: 'text_delta', messageId, delta: 'note https://user:pass' },
    {
      type: 'assistant_end',
      messageId,
      content: 'note https://user:pass',
      toolCalls: [],
      usage: STATS.usage,
    },
    { type: 'assistant_start', messageId: 'assistant-tail-2', turn: 2 },
    { type: 'text_delta', messageId: 'assistant-tail-2', delta: 'note https://user:1234' },
    { type: 'error', message: `fatal ${SECRET} https://user:password@host`, fatal: true },
    {
      type: 'run_completed',
      status: 'error',
      error: `fatal ${SECRET}`,
      stats: STATS,
    },
  ]);
  const now = new Date().toISOString();
  // Hold the resync detail until the streamed state is inspected, so the
  // already-redacted final detail cannot hide a transient raw tail.
  let releaseDetail!: () => void;
  const detailGate = new Promise<void>((resolve) => {
    releaseDetail = resolve;
  });
  mockSessionDetail(
    page,
    session,
    {
      status: 'error',
      permissionMode: 'auto',
      messages: [
        {
          id: 'user-1',
          sessionId: session.id,
          role: 'user',
          content: 'tails please',
          meta: {},
          createdAt: now,
          toolCalls: [],
        },
        {
          id: messageId,
          sessionId: session.id,
          role: 'assistant',
          content: 'note [redacted]',
          meta: {},
          createdAt: now,
          toolCalls: [],
        },
        {
          id: 'assistant-tail-2',
          sessionId: session.id,
          role: 'assistant',
          content: 'note [redacted]',
          meta: { error: 'fatal [redacted]' },
          createdAt: now,
          toolCalls: [],
        },
      ],
    },
    { gate: detailGate },
  );
  // Record every rendered snapshot so a transient raw tail between
  // deltas (or in the fatal error text) is caught even after resync
  // replaces the transcript with the redacted detail.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __forgeSeen?: string[] }).__forgeSeen = seen;
    const record = () => {
      const text = document.body?.innerText ?? '';
      if (text) seen.push(text);
    };
    new MutationObserver(record).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    record();
  });
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('tails please');
  await composer.press('Enter');
  try {
    // Streamed (pre-resync) state: both tails already masked at
    // assistant_end and at the terminal flush.
    await expect(page.getByText('note [redacted]')).toHaveCount(2, { timeout: 15_000 });
    const streamedText = await page.locator('body').innerText();
    expect(streamedText).not.toContain('user:pass');
    expect(streamedText).not.toContain('user:1234');
    expect(streamedText).not.toContain('user:password@');
    expect(streamedText).not.toContain(SECRET);
  } finally {
    releaseDetail();
  }
  // Post-resync state stays redacted, and no transient snapshot ever
  // rendered a raw truncated URL tail, the raw fatal tail, or SECRET.
  await expect(page.getByText('note [redacted]')).toHaveCount(2, { timeout: 15_000 });
  const bodyText = await page.locator('body').innerText();
  expect(bodyText).not.toContain('user:pass');
  expect(bodyText).not.toContain('user:1234');
  expect(bodyText).not.toContain('user:password@');
  expect(bodyText).not.toContain(SECRET);
  expect(bodyText).toContain('[redacted]');
  const seen = await page.evaluate(
    () => (window as unknown as { __forgeSeen?: string[] }).__forgeSeen ?? [],
  );
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.some((text) => text.includes('user:pass'))).toBe(false);
  expect(seen.some((text) => text.includes('user:1234'))).toBe(false);
  expect(seen.some((text) => text.includes('user:password@'))).toBe(false);
  expect(seen.some((text) => text.includes(SECRET))).toBe(false);
});

test('settles a redacted prompt copy as persisted without restoring the raw draft', async ({
  page,
}) => {
  const session = await createSessionViaUi(page);
  const messageId = 'assistant-prompt-id';
  const rawPrompt = 'open https://alice:hunter2@example.com';
  mockMessagesStream(page, session.id, [
    { type: 'assistant_start', messageId, turn: 1 },
    { type: 'text_delta', messageId, delta: 'done' },
    { type: 'assistant_end', messageId, content: 'done', toolCalls: [], usage: STATS.usage },
    { type: 'run_completed', status: 'error', error: 'boom', stats: STATS },
  ]);
  const now = new Date().toISOString();
  mockSessionDetail(page, session, {
    status: 'idle',
    permissionMode: 'default',
    messages: [
      {
        id: 'user-1',
        sessionId: session.id,
        role: 'user',
        content: 'open https://alice:[redacted]@example.com',
        meta: {},
        createdAt: now,
        toolCalls: [],
      },
      {
        id: messageId,
        sessionId: session.id,
        role: 'assistant',
        content: 'done',
        meta: {},
        createdAt: now,
        toolCalls: [],
      },
    ],
  });
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill(rawPrompt);
  await composer.press('Enter');
  await expect(page.getByText('open https://alice:[redacted]@example.com')).toHaveCount(1, {
    timeout: 15_000,
  });
  await expect(page.getByText('done')).toBeVisible();
  // The redacted settled copy is the same prompt: no restored raw draft
  // and no second raw bubble.
  await expect(composer).toHaveValue('');
  const bodyText = await page.locator('body').innerText();
  expect(bodyText).not.toContain('hunter2');
});
