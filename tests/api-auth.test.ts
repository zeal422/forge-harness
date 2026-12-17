import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE, POST } from '@/app/api/auth/route';
import { ACCESS_TOKEN_COOKIE, resetLoginRateLimit } from '@/lib/access-token';

beforeEach(() => {
  resetLoginRateLimit();
});

afterEach(() => {
  delete process.env.FORGE_ACCESS_TOKEN;
  delete process.env.FORGE_TRUST_PROXY;
});

function postToken(token: string, headers: Record<string, string> = {}): Promise<Response> {
  return POST(
    new Request('http://localhost/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ token }),
    }),
  );
}

describe('access token auth route', () => {
  it('sets an HttpOnly session cookie for the correct token', async () => {
    process.env.FORGE_ACCESS_TOKEN = 'correct-token';
    const response = await postToken('correct-token');
    expect(response.status).toBe(200);
    const cookie = response.headers.get('Set-Cookie') ?? '';
    expect(cookie).toContain(`${ACCESS_TOKEN_COOKIE}=correct-token`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).not.toContain('Secure');
  });

  it('adds the Secure flag for a trusted forwarded TLS proto', async () => {
    process.env.FORGE_ACCESS_TOKEN = 'correct-token';
    process.env.FORGE_TRUST_PROXY = '1';
    const response = await postToken('correct-token', { 'x-forwarded-proto': 'https' });
    expect(response.headers.get('Set-Cookie') ?? '').toContain('Secure');
  });

  it('rejects a wrong token', async () => {
    process.env.FORGE_ACCESS_TOKEN = 'correct-token';
    const response = await postToken('wrong-token');
    expect(response.status).toBe(401);
    expect(response.headers.get('Set-Cookie')).toBeNull();
  });

  it('rate limits repeated failures per client, but never successes', async () => {
    process.env.FORGE_ACCESS_TOKEN = 'correct-token';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await postToken('wrong-token');
      expect(response.status).toBe(401);
    }
    const blocked = await postToken('wrong-token');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBeTruthy();
  });

  it('shares one bucket across rotated X-Forwarded-For when no proxy is trusted', async () => {
    process.env.FORGE_ACCESS_TOKEN = 'correct-token';
    for (let index = 0; index < 10; index += 1) {
      const response = await postToken('wrong-token', {
        'x-forwarded-for': `10.9.${index}.${index}`,
      });
      expect(response.status).toBe(401);
    }
    // The 11th failure, claiming yet another address, hits the same wall:
    // without FORGE_TRUST_PROXY the spoofable header never mints fresh buckets.
    const blocked = await postToken('wrong-token', { 'x-forwarded-for': '10.9.99.99' });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBeTruthy();
  });

  it('segments per-client budgets when the proxy is explicitly trusted', async () => {
    process.env.FORGE_ACCESS_TOKEN = 'correct-token';
    process.env.FORGE_TRUST_PROXY = '1';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await postToken('wrong-token', { 'x-forwarded-for': '203.0.113.9' });
      expect(response.status).toBe(401);
    }
    expect((await postToken('wrong-token', { 'x-forwarded-for': '203.0.113.9' })).status).toBe(429);
    // A different recorded address keeps its own budget.
    const other = await postToken('wrong-token', { 'x-forwarded-for': '203.0.113.10' });
    expect(other.status).toBe(401);
  });

  it('does not count successful sign-ins against the budget', async () => {
    process.env.FORGE_ACCESS_TOKEN = 'correct-token';
    for (let attempt = 0; attempt < 9; attempt += 1) {
      await postToken('wrong-token');
    }
    const success = await postToken('correct-token');
    expect(success.status).toBe(200);
    const another = await postToken('correct-token');
    expect(another.status).toBe(200);
  });

  it('rejects even the correct token while a lockout is armed, then recovers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    try {
      process.env.FORGE_ACCESS_TOKEN = 'correct-token';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await postToken('wrong-token');
      }
      // The 429 wall answers before the token is validated on purpose: a
      // tripped lockout stops candidates from being tested at line speed.
      const blocked = await postToken('correct-token');
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('Retry-After')).toBeTruthy();
      // A pause past the brief lockout lets the correct token through, and
      // the success wipes the client's failure history.
      vi.setSystemTime(new Date('2026-01-01T00:01:10Z'));
      const recovered = await postToken('correct-token');
      expect(recovered.status).toBe(200);
      for (let attempt = 0; attempt < 10; attempt += 1) {
        expect((await postToken('wrong-token')).status).toBe(401);
      }
      expect((await postToken('wrong-token')).status).toBe(429);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps rotated X-Forwarded-For clients with the global budget', async () => {
    process.env.FORGE_ACCESS_TOKEN = 'correct-token';
    process.env.FORGE_TRUST_PROXY = '1';
    for (let index = 0; index < 30; index += 1) {
      const response = await postToken('wrong-token', {
        'x-forwarded-for': `10.9.${index}.${index}`,
      });
      expect(response.status).toBe(401);
    }
    // A 31st failure, from yet another claimed address, still hits the wall:
    // rotating a spoofed forwarded header cannot dodge the limiter.
    const blocked = await postToken('wrong-token', { 'x-forwarded-for': '10.9.99.99' });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBeTruthy();
  });

  it('rejects sign-in when no token is configured', async () => {
    delete process.env.FORGE_ACCESS_TOKEN;
    const response = await postToken('anything');
    expect(response.status).toBe(400);
  });

  it('clears the cookie on logout', async () => {
    const response = await DELETE(new Request('http://localhost/api/auth', { method: 'DELETE' }));
    const cookie = response.headers.get('Set-Cookie') ?? '';
    expect(cookie).toContain(`${ACCESS_TOKEN_COOKIE}=;`);
    expect(cookie).toContain('Max-Age=0');
  });
});
