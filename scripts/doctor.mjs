/**
 * One-shot environment doctor: reports the facts every debugging session
 * otherwise rediscovered by hand — toolchain versions against the pin,
 * dependency state, browser binaries, config presence, gate status and
 * database health. Read-only; never prints secret values.
 *
 * Usage: bun run doctor
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const results = [];
const record = (status, label, detail) => results.push({ status, label, detail });

function capture(command, args) {
  try {
    return { ok: true, output: execFileSync(command, args, { encoding: 'utf8' }).trim() };
  } catch (error) {
    return { ok: false, output: (error.stderr ?? error.message ?? '').toString().trim() };
  }
}

// --- Toolchain against the pin -------------------------------------------
const packageJson = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const pin = typeof packageJson.packageManager === 'string' ? packageJson.packageManager : '';
const pinnedVersion = pin.split('@')[1] ?? '';
const bun = capture('bun', ['--version']);
if (bun.ok) {
  record(
    bun.output === pinnedVersion ? 'ok' : 'warn',
    `bun ${bun.output}`,
    bun.output === pinnedVersion ? `matches pin ${pin}` : `pin is ${pin} — versions differ`,
  );
} else {
  record('fail', 'bun', `not runnable: ${bun.output.slice(0, 120)}`);
}

const node = capture('node', ['--version']);
record(node.ok ? 'ok' : 'fail', `node ${node.output || '?'}`, node.ok ? '' : 'not runnable');

// --- Dependencies ----------------------------------------------------------
if (fs.existsSync('node_modules')) {
  const frozen = capture('bun', ['install', '--frozen-lockfile', '--dry-run']);
  record(
    frozen.ok ? 'ok' : 'warn',
    'dependencies',
    frozen.ok
      ? 'lockfile is satisfied'
      : `bun install --frozen-lockfile disagrees: ${frozen.output.slice(0, 160)}`,
  );
} else {
  record('fail', 'dependencies', 'node_modules missing — run bun install');
}

// --- Browser binaries ------------------------------------------------------
const browsersPath =
  process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(os.homedir(), '.cache', 'ms-playwright');
const chromiumDirs = fs.existsSync(browsersPath)
  ? fs.readdirSync(browsersPath).filter((name) => name.startsWith('chromium'))
  : [];
record(
  chromiumDirs.length > 0 ? 'ok' : 'warn',
  'playwright chromium',
  chromiumDirs.length > 0
    ? `${chromiumDirs.length} build(s) in ${browsersPathsLabel(browsersPath)}`
    : `none under ${browsersPathsLabel(browsersPath)} — bunx playwright install chromium`,
);

function browsersPathsLabel(value) {
  return value.startsWith(os.homedir()) ? value.replace(os.homedir(), '~') : value;
}

// --- Config and gate -------------------------------------------------------
record(
  process.env.FORGE_ACCESS_TOKEN ? 'ok' : 'warn',
  'access gate',
  process.env.FORGE_ACCESS_TOKEN
    ? 'FORGE_ACCESS_TOKEN set — sign-in required'
    : 'FORGE_ACCESS_TOKEN unset — pages and API are unauthenticated (fine for loopback only)',
);
record(
  process.env.FORGE_SECRET_KEY ? 'ok' : 'warn',
  'credential secret',
  process.env.FORGE_SECRET_KEY
    ? 'FORGE_SECRET_KEY set — credentials sealed under it'
    : 'FORGE_SECRET_KEY unset — credentials use the generated file key',
);
record(
  process.env.FORGE_TRUST_PROXY ? 'ok' : 'ok',
  'proxy trust',
  process.env.FORGE_TRUST_PROXY
    ? 'FORGE_TRUST_PROXY on — X-Forwarded-For segments login budgets'
    : 'FORGE_TRUST_PROXY off — forwarded headers are ignored (default)',
);

const zaiKeyConfigured = Boolean(process.env.ZAI_API_KEY?.trim());
record(
  zaiKeyConfigured ? 'ok' : 'warn',
  'LLM config',
  zaiKeyConfigured
    ? 'ZAI_API_KEY set — Z.AI provider configured'
    : 'no ZAI_API_KEY in env — add a Z.AI key in Providers or set ZAI_API_KEY',
);

// --- Database ---------------------------------------------------------------
const dataDir = process.env.HARNESS_DATA ?? path.join(process.cwd(), 'data');
const dbPath = process.env.HARNESS_DB ?? path.join(dataDir, 'harness.db');
if (fs.existsSync(dbPath)) {
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const sessions = db.prepare('SELECT COUNT(*) AS n FROM sessions').get();
    const credentials = db.prepare('SELECT COUNT(*) AS n FROM provider_credentials').get();
    const stranded = db
      .prepare("SELECT COUNT(*) AS n FROM provider_credentials WHERE payload LIKE 'v2:%'")
      .get();
    const version = db.prepare('PRAGMA user_version').get();
    db.close();
    record(
      'ok',
      'database',
      `${sessions.n} session(s), ${credentials.n} credential(s), schema v${version.user_version}`,
    );
    if (!process.env.FORGE_SECRET_KEY && Number(stranded.n) > 0) {
      record(
        'warn',
        'stranded credentials',
        `${stranded.n} credential(s) sealed under FORGE_SECRET_KEY, which is unset — set the same secret or re-enter them`,
      );
    }
  } catch (error) {
    record('fail', 'database', `cannot read ${dbPath}: ${error.message}`);
  }
} else {
  record('warn', 'database', `no database yet at ${dbPath} — created on first run`);
}

// --- Report -----------------------------------------------------------------
const width = Math.max(...results.map((row) => row.label.length));
for (const row of results) {
  const mark = row.status === 'ok' ? '[ok]  ' : row.status === 'warn' ? '[warn]' : '[FAIL]';
  console.log(`${mark} ${row.label.padEnd(width)}  ${row.detail}`);
}
const failures = results.filter((row) => row.status === 'fail').length;
const warnings = results.filter((row) => row.status === 'warn').length;
console.log('');
console.log(
  failures > 0
    ? `doctor: ${failures} problem(s), ${warnings} warning(s)`
    : `doctor: healthy (${warnings} warning(s))`,
);
process.exit(failures > 0 ? 1 : 0);
