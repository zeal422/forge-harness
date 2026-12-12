import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

function runGuard(args: string[], env: Record<string, string | undefined>) {
  return execFileAsync('node', ['scripts/serve-network.mjs', ...args], {
    env: { PATH: process.env.PATH, NODE_ENV: 'test', ...env },
  });
}

describe('network serve guard', () => {
  it('refuses to serve all interfaces without an access token', async () => {
    await expect(
      runGuard(['start', '--check'], { FORGE_ACCESS_TOKEN: undefined }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        'Refusing to serve on all interfaces without FORGE_ACCESS_TOKEN',
      ),
    });
  });

  it('passes the check once a token is configured', async () => {
    const { stdout } = await runGuard(['start', '--check'], { FORGE_ACCESS_TOKEN: 'a-token' });
    expect(stdout).toContain('network mode ready');
  });

  it('rejects unknown serve commands', async () => {
    await expect(
      runGuard(['build', '--check'], { FORGE_ACCESS_TOKEN: 'a-token' }),
    ).rejects.toMatchObject({
      code: 2,
    });
  });
});

describe('serve command wiring', () => {
  it('binds loopback by default and keeps all-interfaces behind the guarded command', async () => {
    const packageJson = JSON.parse(await readFile('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(packageJson.scripts.dev).toContain('-H 127.0.0.1');
    expect(packageJson.scripts.start).toContain('-H 127.0.0.1');
    expect(packageJson.scripts.dev).not.toContain('0.0.0.0');
    expect(packageJson.scripts.start).not.toContain('0.0.0.0');
    // All-interfaces mode exists only through the guarded command.
    expect(packageJson.scripts['dev:network']).toBe('node scripts/serve-network.mjs dev');
    expect(packageJson.scripts['start:network']).toBe('node scripts/serve-network.mjs start');
  });
});
