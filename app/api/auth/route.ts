import { apiError, assertSameOrigin, json, safeJsonBody } from '@/lib/api';
import {
  ACCESS_TOKEN_COOKIE,
  clearLoginAttempts,
  cookieFlags,
  loginAttemptsExceeded,
  proxiesAreTrusted,
  recordLoginAttempt,
  timingSafeEqual,
} from '@/lib/access-token';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const COOKIE_MAX_AGE = 12 * 60 * 60;

/**
 * Per-client key for the failure budget. X-Forwarded-For is only consulted
 * when the operator opted in with FORGE_TRUST_PROXY: on a direct bind the
 * header is fully client-controlled, and trusting it would let anyone mint
 * fresh per-client buckets by rotating a spoofed value. With the setting off
 * every caller shares one bucket; with it on, the leftmost entry is the
 * address recorded by a proxy chain that overwrites the header.
 */
function clientKey(req: Request): string {
  if (!proxiesAreTrusted()) return 'local';
  return req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'local';
}

export async function POST(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const expected = process.env.FORGE_ACCESS_TOKEN;
  if (!expected) return apiError('Access tokens are not configured on this instance.', 400);

  const limit = loginAttemptsExceeded(clientKey(req));
  if (limit.exceeded) {
    return apiError(
      `Too many sign-in attempts. Try again in ${limit.retryAfterSeconds} seconds.`,
      429,
      { 'Retry-After': String(limit.retryAfterSeconds) },
    );
  }

  const body = await safeJsonBody(req, { maxBytes: 4096 });
  if (body === null) return apiError('Invalid request body.', 400);
  const token = typeof body.token === 'string' ? body.token : '';
  if (!token || !timingSafeEqual(token, expected)) {
    recordLoginAttempt(clientKey(req));
    return apiError('Invalid access token.', 401);
  }
  const response = json({ ok: true });
  // A correct token proves the client legitimate; wipe their failure history
  // so past typos do not shorten the next budget.
  clearLoginAttempts(clientKey(req));
  response.headers.set(
    'Set-Cookie',
    `${ACCESS_TOKEN_COOKIE}=${encodeURIComponent(expected)}; ${cookieFlags(req)}; Max-Age=${COOKIE_MAX_AGE}`,
  );
  return response;
}

export async function DELETE(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const response = json({ ok: true });
  response.headers.set('Set-Cookie', `${ACCESS_TOKEN_COOKIE}=; ${cookieFlags(req)}; Max-Age=0`);
  return response;
}
