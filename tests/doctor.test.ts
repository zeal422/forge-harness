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
let fakeNodeDir: string;
let acceptedNodeDir: string;

beforeAll(() => {
  shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bun-shim-'));
  fs.writeFileSync(path.join(shimDir, 'bun'), `#!/bin/sh\necho ${pin}\n`, { mode: 0o755 });
  // Doctor probes `node` from PATH for its version row: this shim makes
  // the reported toolchain an unsupported Node 23 while the doctor
  // itself still runs under the real binary.
  fakeNodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-node-shim-'));
  fs.writeFileSync(path.join(fakeNodeDir, 'node'), '#!/bin/sh\necho v23.11.1\n', { mode: 0o755 });
  acceptedNodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-node-ok-shim-'));
  fs.writeFileSync(path.join(acceptedNodeDir, 'node'), '#!/bin/sh\necho v22.16.0\n', {
    mode: 0o755,
  });
});

afterAll(() => {
  fs.rmSync(shimDir, { recursive: true, force: true });
  fs.rmSync(fakeNodeDir, { recursive: true, force: true });
  fs.rmSync(acceptedNodeDir, { recursive: true, force: true });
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

  it('fails the node row when the reported toolchain is Node 23', async () => {
    const env = doctorEnv({
      PATH: `${fakeNodeDir}${path.delimiter}${shimDir}${path.delimiter}${process.env.PATH}`,
    });
    let stdout = '';
    let exitCode = 0;
    try {
      const result = await execFileAsync(process.execPath, ['scripts/doctor.mjs'], { env });
      stdout = result.stdout;
    } catch (error) {
      const failed = error as { stdout?: string; code?: number };
      stdout = failed.stdout ?? '';
      exitCode = failed.code ?? 1;
    }
    expect(exitCode).not.toBe(0);
    expect(stdout).toContain('[FAIL]');
    expect(stdout).toContain('node v23.11.1');
    expect(stdout).toContain('>=22.16 <23 || >=24');
  });

  it('accepts the node row when the reported toolchain satisfies engines', async () => {
    const env = doctorEnv({
      PATH: `${acceptedNodeDir}${path.delimiter}${shimDir}${path.delimiter}${process.env.PATH}`,
    });
    const { stdout } = await execFileAsync(process.execPath, ['scripts/doctor.mjs'], { env });
    expect(stdout).toContain('node v22.16.0');
    expect(stdout).toContain('satisfies engines');
    expect(stdout).toContain('doctor: healthy');
  });
});
