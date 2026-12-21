import { afterEach, describe, expect, it } from 'vitest';
import { POST as postQuestions } from '@/app/api/questions/route';
import { POST as postApprovals } from '@/app/api/approvals/route';
import { POST as postRewind } from '@/app/api/sessions/[id]/rewind/route';
import { POST as postProviderTest } from '@/app/api/providers/[id]/test/route';
import { POST as postOAuthStart } from '@/app/api/providers/[id]/oauth/start/route';
import { POST as postPermissions } from '@/app/api/permissions/route';
import { getStore } from '@/lib/db';
import { getRunRegistry } from '@/lib/agent/run-registry';

function oversizedRequest(url: string, extraHeaders: Record<string, string> = {}): Request {
  const body = JSON.stringify({ content: 'x'.repeat(1_100_000) });
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'content-length': String(body.length),
      ...extraHeaders,
    },
    body,
  });
}

describe('oversized bodies answer 413 instead of throwing', () => {
  it('questions route', async () => {
    const response = await postQuestions(oversizedRequest('http://localhost:3000/api/questions'));
    expect(response.status).toBe(413);
  });

  it('approvals route', async () => {
    const response = await postApprovals(oversizedRequest('http://localhost:3000/api/approvals'));
    expect(response.status).toBe(413);
  });

  it('rewind route', async () => {
    const response = await postRewind(
      oversizedRequest('http://localhost:3000/api/sessions/s1/rewind'),
      { params: Promise.resolve({ id: 's1' }) },
    );
    expect(response.status).toBe(413);
  });
});

describe('provider test same-origin guard', () => {
  it('rejects a cross-origin POST before any provider call', async () => {
    const response = await postProviderTest(
      new Request('http://localhost:3000/api/providers/anthropic/test', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
      }),
      { params: Promise.resolve({ id: 'anthropic' }) },
    );
    expect(response.status).toBe(403);
  });

  it('passes the guard without an Origin and 404s an unknown provider', async () => {
    const response = await postProviderTest(
      new Request('http://localhost:3000/api/providers/nope/test', { method: 'POST' }),
      { params: Promise.resolve({ id: 'nope' }) },
    );
    expect(response.status).toBe(404);
  });
});

describe('permission rule session validation', () => {
  function postRule(body: Record<string, unknown>): Request {
    return new Request('http://localhost:3000/api/permissions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('answers 404 (not a foreign-key 500) for a missing session', async () => {
    const response = await postPermissions(
      postRule({
        tool: 'bash',
        pattern: 'ls *',
        effect: 'allow',
        scope: 'session',
        sessionId: 'missing-session-123',
      }),
    );
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'Session not found.' });
  });

  it('answers 400 for a session-scoped rule without a sessionId', async () => {
    const response = await postPermissions(
      postRule({ tool: 'bash', pattern: 'ls *', effect: 'allow', scope: 'session' }),
    );
    expect(response.status).toBe(400);
  });

  it('still creates rules for a real session and for project scope', async () => {
    const session = getStore().createSession({ title: 'Rule target' });
    const scoped = await postPermissions(
      postRule({
        tool: 'bash',
        pattern: 'git status*',
        effect: 'allow',
        scope: 'session',
        sessionId: session.id,
      }),
    );
    expect(scoped.status).toBe(201);
    const project = await postPermissions(
      postRule({ tool: 'bash', pattern: 'ls *', effect: 'allow', scope: 'project' }),
    );
    expect(project.status).toBe(201);
  });
});

describe('OAuth start is a guarded POST', () => {
  afterEach(() => {
    delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
    delete process.env.FORGE_TRUST_PROXY;
  });

  it('rejects a cross-origin POST', async () => {
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = 'test-client-id';
    const response = await postOAuthStart(
      new Request('http://localhost:3000/api/providers/anthropic/oauth/start', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
      }),
      { params: Promise.resolve({ id: 'anthropic' }) },
    );
    expect(response.status).toBe(403);
  });

  it('builds redirect_uri from the host header, ignoring untrusted forwarded headers', async () => {
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = 'test-client-id';
    const response = await postOAuthStart(
      new Request('http://localhost:3000/api/providers/anthropic/oauth/start', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          'X-Forwarded-Host': 'evil.example',
          'X-Forwarded-Proto': 'https',
        },
      }),
      { params: Promise.resolve({ id: 'anthropic' }) },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { authorizeUrl: string };
    const url = new URL(body.authorizeUrl);
    expect(url.searchParams.get('redirect_uri')).toBe(
      'http://localhost:3000/api/providers/anthropic/oauth/callback',
    );
  });
});

describe('questions route contract', () => {
  const registry = getRunRegistry();

  function post(body: Record<string, unknown>): Request {
    return new Request('http://localhost:3000/api/questions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function pending(
    sessionId: string,
    callId: string,
    options: string[],
    optionIds: string[],
    displayOptions?: string[],
  ): Promise<string> {
    return registry.requestQuestion(
      sessionId,
      {
        callId,
        interactionId: `int-${sessionId}-${callId}`,
        toolCallInstanceId: `inst-${sessionId}-${callId}`,
        question: 'pick one',
        options,
        optionIds,
        createdAt: new Date().toISOString(),
      },
      new AbortController().signal,
      displayOptions,
    );
  }

  function startRun(sessionId: string): void {
    registry.start(sessionId, `run-${sessionId}`);
  }

  it('resolves the exact raw option for a matching optionId even over the literal limit', async () => {
    startRun('q-session-1');
    try {
      const promise = pending('q-session-1', 'q1', ['raw alpha', 'raw beta'], ['oid-a', 'oid-b']);
      const response = await postQuestions(
        post({
          callId: 'q1',
          interactionId: 'int-q-session-1-q1',
          sessionId: 'q-session-1',
          answer: 'x'.repeat(9_000),
          optionId: 'oid-b',
        }),
      );
      expect(response.status).toBe(200);
      await expect(promise).resolves.toBe('raw beta');
    } finally {
      registry.finish('q-session-1', 'completed');
    }
  });

  it('resolves literal answers for missing, unknown, and malformed optionIds', async () => {
    startRun('q-session-2');
    try {
      const cases: Array<Record<string, unknown>> = [
        {},
        { optionId: 'unknown-id' },
        { optionId: '' },
        { optionId: 42 },
        { optionId: { nested: true } },
        { optionId: 'x'.repeat(200) },
      ];
      for (const [index, extra] of cases.entries()) {
        const callId = `q-lit-${index}`;
        const promise = pending('q-session-2', callId, ['raw secret option'], ['oid-real']);
        const response = await postQuestions(
          post({
            callId,
            interactionId: `int-q-session-2-${callId}`,
            sessionId: 'q-session-2',
            answer: 'code [redacted]',
            ...extra,
          }),
        );
        expect(response.status).toBe(200);
        await expect(promise).resolves.toBe('code [redacted]');
      }
    } finally {
      registry.finish('q-session-2', 'completed');
    }
  });

  it('answers 400 for over-long non-label literals and leaves the question resolvable', async () => {
    startRun('q-session-3');
    try {
      const promise = pending('q-session-3', 'q1', ['raw'], ['oid-1']);
      const tooLong = await postQuestions(
        post({
          callId: 'q1',
          interactionId: 'int-q-session-3-q1',
          sessionId: 'q-session-3',
          answer: 'y'.repeat(8_001),
        }),
      );
      expect(tooLong.status).toBe(400);
      await expect(tooLong.text()).resolves.toContain('8,000-character limit');
      const corrected = await postQuestions(
        post({
          callId: 'q1',
          interactionId: 'int-q-session-3-q1',
          sessionId: 'q-session-3',
          answer: 'short',
        }),
      );
      expect(corrected.status).toBe(200);
      await expect(promise).resolves.toBe('short');
    } finally {
      registry.finish('q-session-3', 'completed');
    }
  });

  it('resolves an over-long exact display label without an id for old tabs', async () => {
    startRun('q-session-4');
    try {
      const label = `label ${'z'.repeat(9_000)}`;
      const promise = pending('q-session-4', 'q1', ['raw option'], ['oid-1'], [label]);
      const response = await postQuestions(
        post({
          callId: 'q1',
          interactionId: 'int-q-session-4-q1',
          sessionId: 'q-session-4',
          answer: label,
        }),
      );
      expect(response.status).toBe(200);
      await expect(promise).resolves.toBe(label);
    } finally {
      registry.finish('q-session-4', 'completed');
    }
  });

  it('binds resolution to the posted session when call ids collide', async () => {
    startRun('q-session-5a');
    startRun('q-session-5b');
    try {
      const first = pending('q-session-5a', 'shared', ['first raw'], ['oid-first']);
      const second = pending('q-session-5b', 'shared', ['second raw'], ['oid-second']);
      const wrong = await postQuestions(
        post({
          callId: 'shared',
          interactionId: 'int-q-session-5b-shared',
          sessionId: 'q-session-ghost',
          answer: 'label',
          optionId: 'oid-second',
        }),
      );
      expect(wrong.status).toBe(404);
      expect(registry.listPending('q-session-5a').questions).toHaveLength(1);
      expect(registry.listPending('q-session-5b').questions).toHaveLength(1);
      const right = await postQuestions(
        post({
          callId: 'shared',
          interactionId: 'int-q-session-5b-shared',
          sessionId: 'q-session-5b',
          answer: 'label',
          optionId: 'oid-second',
        }),
      );
      expect(right.status).toBe(200);
      await expect(second).resolves.toBe('second raw');
      expect(registry.listPending('q-session-5a').questions).toHaveLength(1);
      void first;
    } finally {
      registry.finish('q-session-5a', 'completed');
      registry.finish('q-session-5b', 'completed');
    }
  });

  it('keeps free-text posts without optionId valid', async () => {
    startRun('q-session-6');
    try {
      const promise = pending('q-session-6', 'q1', ['raw'], ['oid-1']);
      const response = await postQuestions(
        post({
          callId: 'q1',
          interactionId: 'int-q-session-6-q1',
          sessionId: 'q-session-6',
          answer: 'my own words',
        }),
      );
      expect(response.status).toBe(200);
      await expect(promise).resolves.toBe('my own words');
    } finally {
      registry.finish('q-session-6', 'completed');
    }
  });
});
