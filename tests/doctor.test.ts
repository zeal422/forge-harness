import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

// The doctor compares the installed Bun against the packageManager pin, so
// the test shims a `bun` that reports exactly the pinned version. Inheriting
// the host Bun would make this test pass or fail by machine.
const pin = (JSON.parse(fs.readFileSync('package.json', 'utf8')).packageManager as string).replace(
  /^bun@/,
  '',
);
let shimDir: string;

beforeAll(() => {
  shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bun-shim-'));
  fs.writeFileSync(path.join(shimDir, 'bun'), `#!/bin/sh\necho ${pin}\n`, { mode: 0o755 });
});

afterAll(() => {
  fs.rmSync(shimDir, { recursive: true, force: true });
});

function doctorEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${shimDir}${path.delimiter}${process.env.PATH}`,
    NODE_ENV: 'test',
    HARNESS_DATA: '/tmp/doctor-test-data',
    ...extra,
  };
}

describe('doctor command', () => {
  it('reports a healthy checklist and exits zero', async () => {
    const { stdout } = await execFileAsync('node', ['scripts/doctor.mjs'], { env: doctorEnv() });
    expect(stdout).toContain('[ok]   bun');
    expect(stdout).toContain('doctor: healthy');
  });

  it('never prints configured secret values', async () => {
    const { stdout } = await execFileAsync('node', ['scripts/doctor.mjs'], {
      env: doctorEnv({
        FORGE_ACCESS_TOKEN: 'token-must-not-appear',
        FORGE_SECRET_KEY: 'secret-must-not-appear',
      }),
    });
    expect(stdout).not.toContain('token-must-not-appear');
    expect(stdout).not.toContain('secret-must-not-appear');
    expect(stdout).toContain('FORGE_ACCESS_TOKEN set');
    expect(stdout).toContain('FORGE_SECRET_KEY set');
  });
});
