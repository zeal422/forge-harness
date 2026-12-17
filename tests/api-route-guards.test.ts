import { afterEach, describe, expect, it } from 'vitest';
import { POST as postQuestions } from '@/app/api/questions/route';
import { POST as postApprovals } from '@/app/api/approvals/route';
import { POST as postRewind } from '@/app/api/sessions/[id]/rewind/route';
import { POST as postProviderTest } from '@/app/api/providers/[id]/test/route';
import { POST as postOAuthStart } from '@/app/api/providers/[id]/oauth/start/route';
import { POST as postPermissions } from '@/app/api/permissions/route';
import { getStore } from '@/lib/db';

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
