/**
 * Live verification of the login limiter (reviewer rounds 3-7).
 *
 * Modes (third argument):
 *   off — server must run WITHOUT FORGE_TRUST_PROXY. Rotating X-Forwarded-For
 *         must not mint fresh per-client buckets: ten failures from ten
 *         different claimed addresses share one budget, so the 11th is 429.
 *   on  — server must run WITH FORGE_TRUST_PROXY=1 and FORGE_ACCESS_TOKEN set.
 *         1. 30 rotating-XFF failures are checked (401); attempt 31 hits the
 *            global wall (429) before the token is validated;
 *         2. a correct-credential browser sign-in is still 429 while armed;
 *         3. Bearer authentication is unaffected (200) while armed;
 *         4. after the 60s release the wall resets: one more bad attempt is
 *            checked again (401) and a correct-credential sign-in from another
 *            client succeeds (200) — one stray bad attempt no longer re-locks
 *            every browser user.
 *
 * Usage: node scripts/diagnostics/limiter-probe.mjs [baseUrl] [token] [off|on]
 */
const BASE = process.argv[2] ?? 'http://127.0.0.1:3000';
const TOKEN = process.argv[3] ?? 'probe-token-123';
const MODE = process.argv[4] ?? 'on';

let failures = 0;

function check(label, condition, detail = '') {
  const status = condition ? 'PASS' : 'FAIL';
  console.log(`[${status}] ${label}${detail ? ` — ${detail}` : ''}`);
  if (!condition) failures += 1;
}

async function login(token, xff) {
  const headers = { 'Content-Type': 'application/json', Origin: BASE };
  if (xff) headers['X-Forwarded-For'] = xff;
  return fetch(`${BASE}/api/auth`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ token }),
  });
}

const badLogin = (xff) => login('wrong-token', xff);
const goodLogin = (xff) => login(TOKEN, xff);

async function bearerHealth() {
  return fetch(`${BASE}/api/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
}

if (MODE === 'off') {
  console.log('— trust-proxy off: rotation never mints fresh buckets —');
  const statuses = [];
  for (let attempt = 1; attempt <= 11; attempt += 1) {
    statuses.push((await badLogin(`10.9.9.${attempt}`)).status);
  }
  const checked = statuses.slice(0, 10).filter((status) => status === 401).length;
  check('ten rotated failures are checked (401)', checked === 10, statuses.slice(0, 10).join(','));
  check(
    'the 11th rotated failure hits the shared wall (429)',
    statuses[10] === 429,
    `status ${statuses[10]}`,
  );
  const differentAddress = await badLogin('203.0.113.99');
  check(
    'a brand-new claimed address is still walled (no fresh bucket)',
    differentAddress.status === 429,
    `status ${differentAddress.status}`,
  );
} else {
  // 1. Rotation probe with a trusted proxy: per-client buckets stay segmented
  //    and the global bucket is the backstop.
  console.log('— rotation probe (trust-proxy on) —');
  const statuses = [];
  for (let attempt = 1; attempt <= 31; attempt += 1) {
    statuses.push((await badLogin(`10.9.9.${attempt}`)).status);
  }
  const checked = statuses.slice(0, 30).filter((status) => status === 401).length;
  check(
    'attempts 1-30 are checked failures (401)',
    checked === 30,
    statuses.slice(0, 30).join(','),
  );
  check('attempt 31 trips the global wall (429)', statuses[30] === 429, `status ${statuses[30]}`);

  // 2. Correct credentials from a browser-shaped client stay locked out.
  console.log('— browser sign-in while armed —');
  const browser = await goodLogin('192.168.1.50');
  check('correct-credential browser sign-in is 429 while armed', browser.status === 429);

  // 3. Bearer path ignores the limiter entirely.
  console.log('— bearer unaffected —');
  const health = await bearerHealth();
  check(
    'Bearer /api/health is 200 while wall armed',
    health.status === 200,
    `status ${health.status}`,
  );

  // 4. Release after 60s: the bucket resets instead of re-arming on one failure.
  console.log('— release: one bad attempt must not re-lock everyone —');
  console.log('waiting 65s for the lockout to release…');
  await new Promise((resolve) => setTimeout(resolve, 65_000));
  const afterRelease = await goodLogin('192.168.1.50');
  check(
    'correct sign-in succeeds once the wall releases (60s after last failure)',
    afterRelease.status === 200,
    `status ${afterRelease.status}`,
  );
  const strayBad = await badLogin('192.168.1.51');
  check(
    'one stray bad attempt after release is checked (401), not walled',
    strayBad.status === 401,
    `status ${strayBad.status}`,
  );
  const otherClient = await goodLogin('192.168.1.52');
  check(
    'another correct-credential sign-in still succeeds (no global re-lock)',
    otherClient.status === 200,
    `status ${otherClient.status}`,
  );
  const bearerAgain = await bearerHealth();
  check(
    'Bearer still 200 after release',
    bearerAgain.status === 200,
    `status ${bearerAgain.status}`,
  );
}

console.log(failures === 0 ? 'ALL PROBES PASSED' : `${failures} PROBE(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
