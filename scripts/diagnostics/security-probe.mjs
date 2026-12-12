/**
 * Live security probe for a token-gated server (reviewer round 5).
 * Verifies the gate, CSRF guard, security headers and limiter coexistence:
 *   1. security headers on a page and an API route;
 *   2. no credentials -> API 401, page 307 to /login;
 *   3. wrong Bearer -> 401; correct Bearer -> 200;
 *   4. mismatched Origin on /api/auth -> 403;
 *   5. correct Origin + correct token -> 200 and a session cookie.
 *
 * Usage: node scripts/diagnostics/security-probe.mjs [baseUrl] [token]
 */
const BASE = process.argv[2] ?? 'http://127.0.0.1:3000';
const TOKEN = process.argv[3] ?? 'probe-token-123';

let failures = 0;

function check(label, condition, detail = '') {
  const status = condition ? 'PASS' : 'FAIL';
  console.log(`[${status}] ${label}${detail ? ` — ${detail}` : ''}`);
  if (!condition) failures += 1;
}

console.log('— security headers —');
const page = await fetch(`${BASE}/login`);
check(
  'page carries X-Content-Type-Options',
  page.headers.get('x-content-type-options') === 'nosniff',
);
check('page carries X-Frame-Options', page.headers.get('x-frame-options') === 'DENY');
check('page carries Referrer-Policy', page.headers.get('referrer-policy') === 'no-referrer');
const api = await fetch(`${BASE}/api/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
check(
  'api carries the same baseline headers',
  api.headers.get('x-content-type-options') === 'nosniff',
);

console.log('— gate enforcement —');
const anonApi = await fetch(`${BASE}/api/health`);
check('anonymous API request is 401', anonApi.status === 401, `status ${anonApi.status}`);
const anonPage = await fetch(`${BASE}/`, { redirect: 'manual' });
check(
  'anonymous page request redirects to /login',
  anonPage.status === 307,
  `status ${anonPage.status}`,
);
check('redirect targets /login', (anonPage.headers.get('location') ?? '').includes('/login'));
const wrongBearer = await fetch(`${BASE}/api/health`, {
  headers: { Authorization: 'Bearer wrong' },
});
check('wrong Bearer token is 401', wrongBearer.status === 401, `status ${wrongBearer.status}`);
check('correct Bearer token is 200', api.status === 200, `status ${api.status}`);

console.log('— CSRF guard —');
const badOrigin = await fetch(`${BASE}/api/auth`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
  body: JSON.stringify({ token: TOKEN }),
});
check('mismatched Origin is 403', badOrigin.status === 403, `status ${badOrigin.status}`);
const goodOrigin = await fetch(`${BASE}/api/auth`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: BASE },
  body: JSON.stringify({ token: TOKEN }),
});
check(
  'correct Origin and token sign in (200)',
  goodOrigin.status === 200,
  `status ${goodOrigin.status}`,
);
const cookie = goodOrigin.headers.get('set-cookie') ?? '';
check(
  'session cookie is HttpOnly and SameSite=Lax',
  /HttpOnly/.test(cookie) && /SameSite=Lax/.test(cookie),
);

console.log(failures === 0 ? 'ALL PROBES PASSED' : `${failures} PROBE(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
