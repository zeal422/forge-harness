import { execFile } from 'node:child_process';
import http from 'node:http';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

function runExec(args: string[]) {
  return execFileAsync('node', ['scripts/forge-exec.mjs', ...args], {
    env: { PATH: process.env.PATH, NODE_ENV: 'test' },
    timeout: 15_000,
  });
}

describe('forge-exec --timeout', () => {
  it('aborts a hung run at the deadline instead of waiting forever', async () => {
    const server = http.createServer(() => {
      // Accept and never respond.
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no stub port');
      const startedAt = Date.now();
      await expect(
        runExec([
          '--base-url',
          `http://127.0.0.1:${address.port}`,
          '--session',
          'abc',
          '--timeout',
          '1',
          'hello',
        ]),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('Timed out after 1s'),
      });
      expect(Date.now() - startedAt).toBeLessThan(10_000);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects a non-numeric timeout with usage', async () => {
    await expect(runExec(['--timeout', 'nope', 'hello'])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining('Usage: forge-exec'),
    });
  });

  it.each(['0', '-1', '999999999'])('rejects an invalid timeout (%s) with usage', async (value) => {
    await expect(runExec(['--timeout', value, 'hello'])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining('Usage: forge-exec'),
    });
  });
});
