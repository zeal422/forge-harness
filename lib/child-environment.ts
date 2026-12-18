import os from 'node:os';

/**
 * Minimal environment for spawned child processes (Bash, setup commands,
 * MCP servers, git metadata reads). Server-only: this module imports
 * `node:os`, so it must never be imported from client components.
 *
 * Children receive only the fixed allowlist below and no injected
 * `NODE_ENV`, so host secrets never leak into agent commands and a
 * command's own inline assignments still work. Only `PATH`, `HOME`, and
 * `TMPDIR` are derived from the source environment; every other value is
 * fixed. Missing or empty derived values fall back to safe defaults. The
 * `PATH` fallback assumes a POSIX environment, matching the existing
 * `/bin/bash` and `/tmp` defaults.
 */
export function buildEnvironment(
  source: Record<string, string | undefined> = process.env,
): NodeJS.ProcessEnv {
  const env: Record<string, string> = {
    PATH: source.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: source.HOME || os.homedir(),
    TMPDIR: source.TMPDIR || '/tmp',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TERM: 'dumb',
    CI: '1',
    FORCE_COLOR: '0',
    SHELL: '/bin/bash',
    USER: 'harness',
  };
  // Next augments ProcessEnv to require NODE_ENV, but child processes must
  // not receive one. The cast keeps spawn call sites typed without
  // reintroducing the injected value the previous builder set.
  return env as NodeJS.ProcessEnv;
}
