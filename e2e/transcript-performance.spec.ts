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
const RUN_DONE = { type: 'run_completed', status: 'completed', stats: RUN_STATS };

/** Sessions this suite created on the server, deleted again in afterAll. */
const createdSessionIds: string[] = [];

async function createSessionViaUi(page: Page): Promise<Record<string, unknown> & { id: string }> {
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await clickNewSession(page);
  const body = (await (await createdResponse).json()) as {
    session: Record<string, unknown> & { id: string };
  };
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

const TABLE_CONTENT = [
  'Here is the seeded transcript.',
  '',
  '| Col A | Col B |',
  '| --- | --- |',
  '| one | two |',
  '',
  '```ts',
  'const answer = 42;',
  '```',
].join('\n');

const TOOL_CALL = {
  id: 'call-1',
  toolCallInstanceId: 'call-1',
  messageId: 'message-1',
  tool: 'bash',
  args: { command: 'echo seeded' },
  status: 'success',
  result: 'seeded',
  data: {},
  durationMs: 4,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

function transcriptMessages(stage: 1 | 2): Array<Record<string, unknown>> {
  const at = new Date().toISOString();
  const messages: Array<Record<string, unknown>> = [
    {
      id: 'user-1',
      sessionId: '',
      role: 'user',
      content: 'seed the transcript',
      meta: {},
      createdAt: at,
      toolCalls: [],
    },
    {
      id: 'message-1',
      sessionId: '',
      role: 'assistant',
      content: TABLE_CONTENT,
      meta: { usage: RUN_STATS.usage },
      createdAt: at,
      toolCalls: stage === 2 ? [TOOL_CALL] : [],
    },
  ];
  if (stage === 2) {
    messages.push(
      {
        id: 'user-2',
        sessionId: '',
        role: 'user',
        content: 'patch the first message',
        meta: {},
        createdAt: at,
        toolCalls: [],
      },
      {
        id: 'message-2',
        sessionId: '',
        role: 'assistant',
        content: 'Second reply.',
        meta: { usage: RUN_STATS.usage },
        createdAt: at,
        toolCalls: [],
      },
    );
  }
  return messages;
}

test('typing in a long transcript does not remount settled messages', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const session = await createSessionViaUi(page);

  // The mocked streams never persist server-side, so detail reads serve the
  // streamed transcript (updated after each run) instead of letting a later
  // resync replace it with the real, still-empty session detail.
  let detailStage: 1 | 2 = 1;
  await page.route(`**/api/sessions/${session.id}`, (route: Route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        json: {
          session: { ...session, status: 'idle', messages: transcriptMessages(detailStage) },
        },
      });
    }
    return route.fallback();
  });

  // The mocked stream reads `streamEvents` at request time so the second
  // send below can patch the first assistant message after it materialized.
  let streamEvents: SSEEvent[] = [
    {
      type: 'run_started',
      runId: 'run-1',
      sessionId: session.id,
      model: 'glm-5.4',
      permissionMode: 'auto',
    },
    { type: 'turn_started', turn: 1, maxTurns: 40 },
    { type: 'assistant_start', messageId: 'message-1', turn: 1 },
    { type: 'text_delta', messageId: 'message-1', delta: 'Here is the seeded transcript.' },
    {
      type: 'assistant_end',
      messageId: 'message-1',
      content: TABLE_CONTENT,
      toolCalls: [],
      usage: RUN_STATS.usage,
    },
    RUN_DONE,
  ];
  await page.route(`**/api/sessions/${session.id}/messages`, (route: Route) =>
    route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: toSse(streamEvents),
    }),
  );

  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('seed the transcript');
  await composer.press('Enter');
  await expect(page.locator('[data-chat-scroll] table')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-chat-scroll] table')).toContainText('Col A');

  // A later patch to the same assistant message (tool call appended after
  // assistant_end materialized the table) must not remount the table node.
  const tableBeforePatch = await page.evaluate(() => {
    const table = document.querySelector('[data-chat-scroll] table');
    (window as unknown as { __perfTable?: Element }).__perfTable = table ?? undefined;
    return table !== null;
  });
  expect(tableBeforePatch).toBe(true);

  streamEvents = [
    {
      type: 'run_started',
      runId: 'run-2',
      sessionId: session.id,
      model: 'glm-5.4',
      permissionMode: 'auto',
    },
    { type: 'turn_started', turn: 1, maxTurns: 40 },
    {
      type: 'tool_call',
      callId: 'call-1',
      toolCallInstanceId: 'call-1',
      messageId: 'message-1',
      tool: 'bash',
      args: { command: 'echo seeded' },
      risk: 'write',
    },
    {
      type: 'tool_result',
      callId: 'call-1',
      toolCallInstanceId: 'call-1',
      tool: 'bash',
      status: 'success',
      output: 'seeded',
      data: {},
      durationMs: 4,
    },
    { type: 'assistant_start', messageId: 'message-2', turn: 1 },
    {
      type: 'assistant_end',
      messageId: 'message-2',
      content: 'Second reply.',
      toolCalls: [],
      usage: RUN_STATS.usage,
    },
    RUN_DONE,
  ];
  // Flip the detail stage before sending so any completion-triggered
  // detail refresh already returns the completed transcript.
  detailStage = 2;
  await composer.fill('patch the first message');
  await composer.press('Enter');
  await expect(page.getByText('echo seeded')).toBeVisible({ timeout: 15_000 });

  const identityAfterPatch = await page.evaluate(() => {
    const w = window as unknown as { __perfTable?: Element };
    const current = document.querySelector('[data-chat-scroll] table');
    return {
      same: w.__perfTable !== undefined && w.__perfTable === current,
      found: current !== null,
    };
  });
  expect(identityAfterPatch).toEqual({ same: true, found: true });

  // Typing only edits the composer draft; the settled transcript must not
  // mutate at all (every keystroke used to remount every Markdown table).
  await expect(page.locator('[data-chat-scroll] table')).toBeVisible();
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const w = window as unknown as {
      __perfMutations?: number;
      __perfObserver?: MutationObserver;
      __perfRefs?: { table: Element | null; bubble: Element | null; pre: Element | null };
    };
    const scroll = document.querySelector('[data-chat-scroll]');
    if (!scroll) throw new Error('chat scroll container missing');
    w.__perfRefs = {
      table: scroll.querySelector('table'),
      bubble: scroll.querySelector('[data-testid="user-message-bubble"]'),
      pre: scroll.querySelector('pre'),
    };
    w.__perfMutations = 0;
    w.__perfObserver = new MutationObserver((records) => {
      w.__perfMutations =
        (w.__perfMutations ?? 0) + records.filter((record) => record.type === 'childList').length;
    });
    w.__perfObserver.observe(scroll, { childList: true, subtree: true });
  });
  await composer.focus();
  await page.keyboard.type('hello typing isolation');
  await page.waitForTimeout(300);
  const typingResult = await page.evaluate(() => {
    const w = window as unknown as {
      __perfMutations?: number;
      __perfObserver?: MutationObserver;
      __perfRefs?: { table: Element | null; bubble: Element | null; pre: Element | null };
    };
    w.__perfObserver?.disconnect();
    const scroll = document.querySelector('[data-chat-scroll]');
    const refs = w.__perfRefs;
    return {
      mutations: w.__perfMutations ?? -1,
      sameTable: refs?.table != null && refs.table === scroll?.querySelector('table'),
      sameBubble:
        refs?.bubble != null &&
        refs.bubble === scroll?.querySelector('[data-testid="user-message-bubble"]'),
      samePre: refs?.pre != null && refs.pre === scroll?.querySelector('pre'),
    };
  });
  expect(typingResult).toEqual({ mutations: 0, sameTable: true, sameBubble: true, samePre: true });
});
