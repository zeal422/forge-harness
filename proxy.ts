import { type NextRequest, NextResponse } from 'next/server';
import { ACCESS_TOKEN_COOKIE, hasValidAccessToken } from './lib/access-token';

let warnedNoGate = false;

/**
 * Optional access gate for network-exposed instances (Next.js 16 renamed the
 * middleware convention to proxy). Set FORGE_ACCESS_TOKEN to require a
 * session cookie (issued by /api/auth) or a Bearer header. When unset, only
 * loopback Host headers pass, so a DNS-rebinding page cannot reach the local
 * instance through the victim's browser.
 */
export function proxy(req: NextRequest) {
  const expected = process.env.FORGE_ACCESS_TOKEN;
  if (!expected) {
    const host = req.headers.get('host');
    let hostname: string;
    if (host !== null) {
      // Parse the whole header as one host with an optional port. Slicing
      // at a missing bracket used to yield an empty hostname, which then
      // skipped the loopback check entirely. URL normalization strips
      // empty trailing delimiters, so reject them in the raw header first.
      try {
        if (/[/?#@\\\u0000-\u001F\u007F]/.test(host)) {
          throw new Error('delimiters in host header');
        }
        const parsed = new URL(`http://${host}`);
        hostname =
          !parsed.hostname ||
          parsed.username ||
          parsed.password ||
          parsed.pathname !== '/' ||
          parsed.search ||
          parsed.hash
            ? ''
            : parsed.hostname.toLowerCase();
      } catch {
        hostname = '';
      }
    } else {
      hostname = req.nextUrl.hostname.toLowerCase();
    }
    if (!hostname || !['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) {
      return NextResponse.json(
        {
          error:
            'This instance has no access token configured and refuses non-loopback hosts. Set FORGE_ACCESS_TOKEN to expose it beyond this machine.',
        },
        { status: 403 },
      );
    }
    if (!warnedNoGate) {
      warnedNoGate = true;
      console.warn(
        '[forge] FORGE_ACCESS_TOKEN is not set: the sign-in gate is off and every page and API route is unauthenticated. Do not expose this instance to untrusted networks.',
      );
    }
    return NextResponse.next();
  }

  const { pathname } = req.nextUrl;
  if (pathname === '/login' || pathname === '/api/auth') return NextResponse.next();

  const cookie = req.cookies.get(ACCESS_TOKEN_COOKIE)?.value;
  const authorized = hasValidAccessToken(expected, cookie, req.headers.get('authorization'));
  if (authorized) return NextResponse.next();

  if (pathname.startsWith('/api/')) {
    return NextResponse.json(
      { error: 'Unauthorized. Sign in through /login or send a Bearer access token.' },
      { status: 401 },
    );
  }

  const login = new URL('/login', req.url);
  login.searchParams.set('next', pathname);
  return NextResponse.redirect(login);
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
