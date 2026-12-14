// Removes this run's disposable e2e data directories in two modes. The
// directory paths arrive as arguments from the Playwright config, so a
// deferred cleaner can only ever delete its own run's storage, never a
// later run's.
// - `--immediate` runs inside the Playwright web server command before the
//   dev server starts, so the reset happens before instrumentation opens
//   the store at boot. It also sweeps stale `.tmp-e2e-*` directories from
//   crashed runs; that is safe at launch because the web server plugin only
//   starts the command when the port is free, so no live server owns them.
// - Default mode is spawned detached by global teardown (see
//   e2e/global-teardown.ts): waits until the managed server stops
//   listening, then removes only the directories it was handed. Gives up
//   without deleting after the timeout so a later server on the port is
//   never disturbed.
import fs from 'node:fs';
import net from 'node:net';

const PORT = 3000;
const TIMEOUT_MS = 60_000;
const DIR_PATTERN = /^\.tmp-e2e-(data|workspaces)(-[0-9a-z-]+)?$/i;

const args = process.argv.slice(2);
const immediate = args.includes('--immediate');
const requested = args.filter((arg) => !arg.startsWith('--'));
if (requested.some((dir) => !DIR_PATTERN.test(dir))) {
  process.stderr.write(
    `[forge-e2e-clean] refusing unexpected directory paths: ${requested.join(' ')}\n`,
  );
  process.exit(2);
}
const dirs = requested.length > 0 ? requested : ['.tmp-e2e-data', '.tmp-e2e-workspaces'];

function removeDataDirs(targets) {
  for (const dir of targets) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (immediate) {
  removeDataDirs(dirs);
  for (const entry of fs.readdirSync('.', { withFileTypes: true })) {
    if (
      entry.isDirectory() &&
      !entry.isSymbolicLink() &&
      entry.name.startsWith('.tmp-e2e-') &&
      !dirs.includes(entry.name)
    ) {
      fs.rmSync(entry.name, { recursive: true, force: true });
    }
  }
  process.exit(0);
}

const deadline = Date.now() + TIMEOUT_MS;

function portBusy() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: PORT });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

while (Date.now() < deadline) {
  if (!(await portBusy())) {
    removeDataDirs(dirs);
    process.exit(0);
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
}
