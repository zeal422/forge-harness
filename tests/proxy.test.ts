import { afterEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';

afterEach(() => {
  delete process.env.FORGE_ACCESS_TOKEN;
});

describe('access token proxy', () => {
  it('does nothing when no token is configured', () => {
    delete process.env.FORGE_ACCESS_TOKEN;
    const response = proxy(new NextRequest('http://localhost/'));
    expect(response.headers.get('x-middleware-next')).toBe('1');
  });

  it('refuses non-loopback hosts when no token is configured', () => {
    delete process.env.FORGE_ACCESS_TOKEN;
    for (const url of ['http://evil.example/', 'http://192.168.1.5:3000/api/config']) {
      const response = proxy(new NextRequest(url));
      expect(response.status).toBe(403);
    }
  });

  it('refuses malformed or empty host headers when no token is configured', () => {
    delete process.env.FORGE_ACCESS_TOKEN;
    for (const host of [
      '[',
      '[attacker',
      ':',
      '',
      '[::1]x',
      'localhost/path',
      'localhost:3000/path',
      'localhost?x=1',
      'localhost:3000?x=1',
      'localhost#frag',
      'localhost:3000#frag',
      '[::1]/path',
      '[::1]?x',
      '[::1]#frag',
      'user@localhost:3000',
      'localhost/',
      'localhost?',
      'localhost#',
      'localhost:3000/',
      'localhost:3000?',
      'localhost:3000#',
      '[::1]/',
      '[::1]?',
      '[::1]#',
      '@localhost',
      '@localhost:3000',
      'localhost\\',
      'localhost:3000\\',
      '[::1]\\',
      'local\thost',
    ]) {
      const response = proxy(new NextRequest('http://localhost/', { headers: { host } }));
      expect(response.status, host).toBe(403);
    }
  });

  it('allows loopback hosts when no token is configured', () => {
    delete process.env.FORGE_ACCESS_TOKEN;
    for (const url of [
      'http://localhost:3000/',
      'http://127.0.0.1:3000/api/config',
      'http://[::1]:3000/',
    ]) {
      const response = proxy(new NextRequest(url));
      expect(response.headers.get('x-middleware-next')).toBe('1');
    }
  });

  it('redirects page requests without a session cookie', () => {
    process.env.FORGE_ACCESS_TOKEN = 'secret';
    const response = proxy(new NextRequest('http://localhost/'));
    expect([301, 302, 307, 308]).toContain(response.status);
    expect(response.headers.get('location')).toContain('/login?next=%2F');
  });

  it('returns 401 for API requests without a session cookie', () => {
    process.env.FORGE_ACCESS_TOKEN = 'secret';
    const response = proxy(new NextRequest('http://localhost/api/config'));
    expect(response.status).toBe(401);
  });

  it('allows requests with the session cookie or bearer header', () => {
    process.env.FORGE_ACCESS_TOKEN = 'secret';
    const cookie = proxy(
      new NextRequest('http://localhost/', { headers: { cookie: 'forge_token=secret' } }),
    );
    expect(cookie.headers.get('x-middleware-next')).toBe('1');
    const bearer = proxy(
      new NextRequest('http://localhost/api/config', {
        headers: { authorization: 'Bearer secret' },
      }),
    );
    expect(bearer.headers.get('x-middleware-next')).toBe('1');
  });

  it('always allows the login page and auth endpoint', () => {
    process.env.FORGE_ACCESS_TOKEN = 'secret';
    for (const path of ['/login', '/api/auth']) {
      const response = proxy(new NextRequest(`http://localhost${path}`));
      expect(response.headers.get('x-middleware-next')).toBe('1');
    }
  });
});
