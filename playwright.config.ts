import { randomUUID } from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';

// Unique storage per managed run: the deferred teardown cleaner receives
// these paths through the config and deletes only this run's directories,
// never a later run's.
const e2eRunId = randomUUID();
const e2eDataDir = `.tmp-e2e-data-${e2eRunId}`;
const e2eWorkspacesDir = `.tmp-e2e-workspaces-${e2eRunId}`;

export default defineConfig({
  testDir: './e2e',
  globalTeardown: './e2e/global-teardown.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: 'http://127.0.0.1:3000',
    trace: 'on-first-retry',
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined,
    },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: process.env.PLAYWRIGHT_SKIP_WEBSERVER
    ? undefined
    : {
        command: `bun e2e/clean-e2e-data.mjs --immediate ${e2eDataDir} ${e2eWorkspacesDir} && bun run dev`,
        url: 'http://127.0.0.1:3000',
        // The launch command resets the disposable data directories before
        // the dev server starts (instrumentation opens the store at boot,
        // so cleaning after launch would not reset the live database). Set
        // PLAYWRIGHT_REUSE_SERVER=1 to reuse a server already on the port;
        // the command, and its cleanup, do not run in that case.
        reuseExistingServer: process.env.PLAYWRIGHT_REUSE_SERVER === '1',
        timeout: 120000,
        env: {
          HARNESS_DATA: `./${e2eDataDir}`,
          HARNESS_WORKSPACES: `./${e2eWorkspacesDir}`,
          // Missing unless a test creates it: keeps the developer's real
          // global instructions file out of every e2e prompt assertion. The
          // path lives inside this run's data dir so the existing cleaner
          // removes it with everything else.
          FORGE_GLOBAL_INSTRUCTIONS: `./${e2eDataDir}/global/AGENTS.md`,
        },
      },
});
