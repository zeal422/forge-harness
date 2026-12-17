import { afterEach, describe, expect, it } from 'vitest';
import {
  clearLoginAttempts,
  cookieFlags,
  hasValidAccessToken,
  loginAttemptsExceeded,
  recordLoginAttempt,
  resetLoginRateLimit,
  timingSafeEqual,
} from '@/lib/access-token';

afterEach(() => {
  delete process.env.FORGE_ACCESS_TOKEN;
  delete process.env.FORGE_TRUST_PROXY;
});

describe('cookieFlags', () => {
  it('ignores a spoofed forwarded proto without proxy trust', () => {
    delete process.env.FORGE_TRUST_PROXY;
    const req = new Request('http://localhost:3000/login', {
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(cookieFlags(req)).not.toContain('Secure');
  });

  it('honors the forwarded proto under proxy trust', () => {
    process.env.FORGE_TRUST_PROXY = '1';
    const req = new Request('http://localhost:3000/login', {
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(cookieFlags(req)).toContain('Secure');
  });

  it('marks Secure from the request URL scheme alone', () => {
    const req = new Request('https://forge.example.com/login');
    expect(cookieFlags(req)).toContain('Secure');
  });
});

describe('access token helpers', () => {
  it('compares tokens without leaking length or content', () => {
    expect(timingSafeEqual('secret', 'secret')).toBe(true);
    expect(timingSafeEqual('secret', 'secreT')).toBe(false);
    expect(timingSafeEqual('secret', 'short')).toBe(false);
  });

  it('accepts a matching cookie or bearer header', () => {
    expect(hasValidAccessToken('secret', 'secret', null)).toBe(true);
    expect(hasValidAccessToken('secret', undefined, 'Bearer secret')).toBe(true);
    expect(hasValidAccessToken('secret', 'wrong', 'Bearer wrong')).toBe(false);
    expect(hasValidAccessToken(undefined, undefined, null)).toBe(true);
  });
});

describe('login rate limiter', () => {
  afterEach(() => {
    resetLoginRateLimit();
  });

  it('trips after ten failures and releases a minute after the last one', () => {
    for (let index = 0; index < 10; index += 1) recordLoginAttempt('client', index * 1000);
    const tripped = loginAttemptsExceeded('client', 10_000);
    expect(tripped.exceeded).toBe(true);
    expect(tripped.retryAfterSeconds).toBe(59);
    expect(loginAttemptsExceeded('client', 69_001).exceeded).toBe(false);
  });

  it('extends the lockout while failures keep arriving during it', () => {
    for (let index = 0; index < 10; index += 1) recordLoginAttempt('client', index * 1000);
    expect(loginAttemptsExceeded('client', 30_000).exceeded).toBe(true);
    recordLoginAttempt('client', 30_000);
    expect(loginAttemptsExceeded('client', 30_500).exceeded).toBe(true);
    expect(loginAttemptsExceeded('client', 90_500).exceeded).toBe(false);
  });

  it('resets the tripped bucket once the lockout is served', () => {
    for (let index = 0; index < 10; index += 1) recordLoginAttempt('client', index * 1000);
    expect(loginAttemptsExceeded('client', 10_000).exceeded).toBe(true);
    // Release resets the bucket: one more bad attempt starts a fresh budget
    // instead of pushing the stale count back over the limit.
    expect(loginAttemptsExceeded('client', 70_000).exceeded).toBe(false);
    recordLoginAttempt('client', 70_500);
    expect(loginAttemptsExceeded('client', 70_600).exceeded).toBe(false);
    // A full new burst is required to trip it again.
    for (let index = 0; index < 9; index += 1) recordLoginAttempt('client', 70_600 + index);
    expect(loginAttemptsExceeded('client', 70_700).exceeded).toBe(true);
  });

  it('one bad attempt after a global lockout releases does not re-lock everyone', () => {
    for (let index = 0; index < 30; index += 1) recordLoginAttempt(`10.9.${index}.1`, index * 10);
    expect(loginAttemptsExceeded('anyone', 1_000).exceeded).toBe(true);
    expect(loginAttemptsExceeded('anyone', 61_000).exceeded).toBe(false);
    recordLoginAttempt('someone-else', 61_500);
    expect(loginAttemptsExceeded('everyone', 61_600).exceeded).toBe(false);
  });

  it('grants a fresh budget once failures age out of the window', () => {
    for (let index = 0; index < 10; index += 1) recordLoginAttempt('client', index * 1000);
    expect(loginAttemptsExceeded('client', 301_000).exceeded).toBe(false);
  });

  it('a success clears the client bucket but the global count stands', () => {
    for (let index = 0; index < 10; index += 1) recordLoginAttempt('client', index * 1000);
    expect(loginAttemptsExceeded('client', 10_000).exceeded).toBe(true);
    clearLoginAttempts('client');
    expect(loginAttemptsExceeded('client', 10_000).exceeded).toBe(false);
  });

  it('global budget trips even when every failure rotates its client key', () => {
    for (let index = 0; index < 30; index += 1) recordLoginAttempt(`10.9.${index}.1`, index * 10);
    const rotating = loginAttemptsExceeded('10.9.99.99', 1_000);
    expect(rotating.exceeded).toBe(true);
    expect(rotating.retryAfterSeconds).toBe(60);
  });

  it('global budget stays open below the cap', () => {
    for (let index = 0; index < 29; index += 1) recordLoginAttempt(`10.9.${index}.1`, index * 10);
    expect(loginAttemptsExceeded('10.9.99.99', 1_000).exceeded).toBe(false);
  });

  it('prunes stale buckets once the map grows past its cap', () => {
    const stale = -6 * 60 * 1000; // six minutes ago: outside the window
    for (let index = 0; index < 5_000; index += 1) recordLoginAttempt(`stale-${index}`, stale);
    for (let index = 0; index < 5_001; index += 1) recordLoginAttempt(`fresh-${index}`, 0);
    // Crossing the cap triggers the sweep; expired buckets are dropped while
    // active clients keep both their history and their budget. Evaluate after
    // the global bucket's own lockout has released so per-client behavior is
    // observable.
    expect(loginAttemptsExceeded('stale-0', 70_000).exceeded).toBe(false);
    expect(loginAttemptsExceeded('fresh-0', 70_000).exceeded).toBe(false);
    for (let index = 0; index < 10; index += 1) recordLoginAttempt('fresh-0', 70_000 + index);
    expect(loginAttemptsExceeded('fresh-0', 70_500).exceeded).toBe(true);
  });

  it('bounds the bucket map past the cap while keeping the global budget', () => {
    for (let index = 0; index < 10_003; index += 1) {
      recordLoginAttempt(`flood-${index}`, index * 20);
    }
    // The global bucket survived eviction: every caller still trips it.
    expect(loginAttemptsExceeded('flood-0', 200_040).exceeded).toBe(true);
    expect(loginAttemptsExceeded('never-seen', 200_040).exceeded).toBe(true);
  });
});
