import { spawn } from 'node:child_process';

/**
 * Explicit all-interfaces serve mode. The default `dev`/`start` commands bind
 * loopback only; this command is the deliberate opt-in for reaching the
 * instance from other machines, and it refuses to start without an access
 * token because an unauthenticated server on 0.0.0.0 trusts the whole network.
 *
 * Usage: node scripts/serve-network.mjs <dev|start> [--check]
 *   --check  validate the environment and exit without starting a server
 */
const [command, ...flags] = process.argv.slice(2);
const checkOnly = flags.includes('--check');

if (command !== 'dev' && command !== 'start') {
  console.error('Usage: node scripts/serve-network.mjs <dev|start> [--check]');
  process.exit(2);
}

if (!process.env.FORGE_ACCESS_TOKEN) {
  console.error('');
  console.error('[forge] Refusing to serve on all interfaces without FORGE_ACCESS_TOKEN.');
  console.error('[forge] Network mode binds 0.0.0.0, so every reachable interface');
  console.error('[forge] gets the sign-in gate. Set a strong token first, for example:');
  console.error('[forge]   FORGE_ACCESS_TOKEN="$(openssl rand -hex 32)" bun run start:network');
  console.error('[forge] or use "bun run dev" / "bun run start" for the loopback-only default.');
  console.error('');
  process.exit(1);
}

if (checkOnly) {
  console.log(`[forge] network mode ready: next ${command} on 0.0.0.0:${process.env.PORT ?? 3000}`);
  process.exit(0);
}

const port = process.env.PORT ?? '3000';
const child = spawn('next', [command, '-p', String(port), '-H', '0.0.0.0'], {
  stdio: 'inherit',
  env: process.env,
});
// Forward termination signals to the server child: without this, killing
// the wrapper (service manager stop) orphans the listening next process.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    child.kill(signal);
  });
}
child.on('error', (error) => {
  console.error(`[forge] failed to start next ${command}: ${error.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  process.exit(signal ? 1 : (code ?? 1));
});
