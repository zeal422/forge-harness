export const ACCESS_TOKEN_COOKIE = 'forge_token';

const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
/** Lockouts release this long after the most recent failure, not after the window. */
const LOGIN_LOCKOUT_MS = 60 * 1000;
/**
 * All-clients failure budget. Client-supplied X-Forwarded-For values can be
 * rotated to dodge the per-client budget on a direct bind; this bucket counts
 * every failed sign-in no matter what the request claims.
 */
const GLOBAL_MAX_ATTEMPTS = 30;

/** Constant-time string comparison; avoids leaking the token through timing. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * Whether client-supplied forwarding headers may be trusted. Off by default:
 * on a direct bind they are fully attacker-controlled, so X-Forwarded-For
 * must not segment the login failure budget (every caller shares one
 * bucket) and forwarded host/proto must not widen the same-origin check or
 * shape an OAuth redirect_uri. Enable only behind a reverse proxy that
 * overwrites the headers.
 */
export function proxiesAreTrusted(): boolean {
  const value = process.env.FORGE_TRUST_PROXY?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

export function hasValidAccessToken(
  expected: string | undefined,
  cookie: string | undefined,
  authorization: string | null,
): boolean {
  if (!expected) return true;
  if (cookie !== undefined && timingSafeEqual(cookie, expected)) return true;
  return authorization !== null && timingSafeEqual(authorization, `Bearer ${expected}`);
}

interface LoginAttempt {
  timestamps: number[];
}

const loginAttempts = new Map<string, LoginAttempt>();

/** Key of the all-clients failure bucket fed alongside every per-client one. */
const GLOBAL_BUCKET = '__global__';

function activeTimestamps(key: string, now: number): number[] {
  return (loginAttempts.get(key)?.timestamps ?? []).filter(
    (stamp) => now - stamp < LOGIN_WINDOW_MS,
  );
}

/** Milliseconds left in a tripped bucket's lockout, or null while usable. */
function lockoutRemaining(key: string, maxAttempts: number, now: number): number | null {
  const timestamps = activeTimestamps(key, now);
  if (timestamps.length < maxAttempts) return null;
  const newest = Math.max(...timestamps);
  const remaining = newest + LOGIN_LOCKOUT_MS - now;
  if (remaining <= 0) {
    // The lockout has been served in full. Drop the bucket instead of letting
    // its old failures linger inside the window: without this, one new bad
    // attempt after release would push the count back over the budget and
    // re-trip the lockout — for the global bucket that would lock every
    // browser user out again. Resetting grants a fresh failure budget.
    loginAttempts.delete(key);
    return null;
  }
  return remaining;
}

/**
 * Sliding-window limiter for /api/auth failures. Failures are counted per
 * client and in a global bucket that rotating client-supplied X-Forwarded-For
 * headers cannot evade. Once a bucket collects its failure budget inside
 * LOGIN_WINDOW_MS it rejects attempts until LOGIN_LOCKOUT_MS has passed since
 * the most recent failure, and failures recorded while the lockout is active
 * extend it. Once the lockout has been served the bucket resets, so a single
 * new bad attempt after release starts a fresh budget instead of instantly
 * re-tripping the lockout — for the global bucket that would re-lock every
 * browser user. The route answers 429 before validating the token on purpose:
 * a tripped bucket stops candidates from being tested rather than merely
 * relabeling them, which is what keeps a scripted brute force off line speed.
 * A successful sign-in clears the client's own bucket, and Bearer
 * authentication bypasses /api/auth entirely. State is per process; only
 * failures count.
 */
export function loginAttemptsExceeded(
  key: string,
  now: number = Date.now(),
): { exceeded: boolean; retryAfterSeconds: number } {
  const perClient = lockoutRemaining(key, LOGIN_MAX_ATTEMPTS, now);
  const global = lockoutRemaining(GLOBAL_BUCKET, GLOBAL_MAX_ATTEMPTS, now);
  const remainingMs = Math.max(perClient ?? 0, global ?? 0);
  if (remainingMs > 0) {
    return { exceeded: true, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
  }
  return { exceeded: false, retryAfterSeconds: 0 };
}

export function recordLoginAttempt(key: string, now: number = Date.now()): void {
  recordIntoBucket(key, now);
  recordIntoBucket(GLOBAL_BUCKET, now);
}

function recordIntoBucket(key: string, now: number): void {
  const timestamps = activeTimestamps(key, now);
  timestamps.push(now);
  loginAttempts.set(key, { timestamps });
  if (loginAttempts.size > 10_000) {
    for (const [bucket, value] of loginAttempts) {
      if (value.timestamps.every((stamp) => now - stamp >= LOGIN_WINDOW_MS)) {
        loginAttempts.delete(bucket);
      }
    }
    // Rotated fresh keys are not expired, so the sweep alone cannot bound
    // the map: evict oldest buckets (never the global one, which backs the
    // per-client budgets) until the size is back under the cap.
    for (const bucket of loginAttempts.keys()) {
      if (loginAttempts.size <= 10_000) break;
      if (bucket !== GLOBAL_BUCKET) loginAttempts.delete(bucket);
    }
  }
}

/** Called when a sign-in succeeds so past typos do not shorten the next budget. */
export function clearLoginAttempts(key: string): void {
  loginAttempts.delete(key);
}

/** Only tests need to clear limiter state between cases. */
export function resetLoginRateLimit(): void {
  loginAttempts.clear();
}

/**
 * Secure only makes sense over TLS; over plain HTTP the browser drops the
 * cookie. The forwarded proto only counts under proxy trust: on a direct
 * bind a spoofed header could force Secure over plain HTTP (breaking
 * login delivery) or mask the real scheme.
 */
export function cookieFlags(request: Request): string {
  const forwardedProto = proxiesAreTrusted()
    ? request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
    : undefined;
  const isHttps = request.url.startsWith('https:') || forwardedProto === 'https';
  return 'Path=/; HttpOnly; SameSite=Lax' + (isHttps ? '; Secure' : '');
}
