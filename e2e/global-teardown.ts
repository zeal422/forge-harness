import { spawn } from 'node:child_process';

/**
 * Playwright runs global teardown before it stops the managed web server,
 * while that server still holds the storage the tests opened. Deleting the
 * data directories at that point would unlink live database files, so the
 * teardown spawns a detached cleaner that removes them only after the
 * server port frees. The cleaner receives this run's unique storage paths
 * from the config, so it can never delete a later run's directories. This
 * also covers `PLAYWRIGHT_REUSE_SERVER=1` runs where Playwright started
 * the server itself because the port was free: the cleaner still waits
 * for the port and then removes only this run's paths. With
 * `PLAYWRIGHT_SKIP_WEBSERVER=1` there is no web server config and nothing
 * to clean, so no cleaner is spawned.
 */
export default function scheduleE2eCleanup(config?: {
  webServer?: { env?: Record<string, string | undefined> } | null;
}): void {
  const env = config?.webServer?.env;
  const dirs = [env?.HARNESS_DATA, env?.HARNESS_WORKSPACES]
    .filter((dir): dir is string => typeof dir === 'string' && dir.length > 0)
    .map((dir) => dir.replace(/^\.\//, ''));
  if (dirs.length === 0) return;
  const child = spawn(process.execPath, ['e2e/clean-e2e-data.mjs', ...dirs], {
    detached: true,
    stdio: 'ignore',
  });
  child.on('error', (error) => {
    process.stderr.write(
      `[forge-e2e] could not spawn the deferred data cleaner: ${error.message}\n`,
    );
  });
  child.unref();
}
