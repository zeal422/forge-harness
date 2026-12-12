import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { HarnessStore } from '@/lib/db';
import { DatabaseSync } from 'node:sqlite';
import { decryptJsonWithSecret } from '@/lib/providers/crypto';

const execFileAsync = promisify(execFile);
let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rotation-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.FORGE_SECRET_KEY;
});

describe('credential secret rotation', () => {
  it('re-seals v2 rows so the new secret decrypts what the old one sealed', () => {
    const dbPath = path.join(dir, 'rotate.db');
    process.env.FORGE_SECRET_KEY = 'old-operator-secret';
    const sealing = new HarnessStore(dbPath);
    sealing.setProviderCredential('deepseek', { kind: 'api-key', apiKey: 'sk-live-123' });
    sealing.close();

    // Rotate old -> new through the same store API the CLI uses.
    const rotating = new HarnessStore(dbPath);
    const result = rotating.rotateCredentialSecrets('old-operator-secret', 'new-operator-secret');
    expect(result).toEqual({ rotated: 1, skipped: 0, failed: 0, failedProviders: [] });
    rotating.close();

    process.env.FORGE_SECRET_KEY = 'new-operator-secret';
    const reopened = new HarnessStore(dbPath);
    expect(reopened.getProviderCredential('deepseek')).toEqual({
      kind: 'api-key',
      apiKey: 'sk-live-123',
      label: undefined,
    });
    reopened.close();

    // The re-sealed row no longer opens under the old secret.
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare('SELECT payload FROM provider_credentials WHERE provider_id = ?')
      .get('deepseek') as { payload: string };
    db.close();
    expect(() => decryptJsonWithSecret('old-operator-secret', row.payload)).toThrow();
  });

  it('leaves v1 rows untouched and reports rows the old secret cannot open', () => {
    const dbPath = path.join(dir, 'mixed.db');
    delete process.env.FORGE_SECRET_KEY;
    const sealing = new HarnessStore(dbPath);
    sealing.setProviderCredential('legacy', { kind: 'api-key', apiKey: 'sk-legacy-1' });
    sealing.close();

    const rotating = new HarnessStore(dbPath);
    process.env.FORGE_SECRET_KEY = 'sealed-secret';
    rotating.setProviderCredential('current', { kind: 'api-key', apiKey: 'sk-current-1' });
    // 'other' is sealed under a secret the rotation does not know.
    process.env.FORGE_SECRET_KEY = 'unrelated-secret';
    rotating.setProviderCredential('other', { kind: 'api-key', apiKey: 'sk-other-1' });
    const result = rotating.rotateCredentialSecrets('sealed-secret', 'next-secret');
    expect(result.rotated).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.failedProviders).toEqual(['other']);
    rotating.close();

    // The v1 row still decrypts with no secret at all (generated file key).
    delete process.env.FORGE_SECRET_KEY;
    const reopened = new HarnessStore(dbPath);
    expect(reopened.getProviderCredential('legacy')).toEqual({
      kind: 'api-key',
      apiKey: 'sk-legacy-1',
      label: undefined,
    });
    reopened.close();
  });

  it('flags stranded v2 rows only when the secret is absent', () => {
    const dbPath = path.join(dir, 'stranded.db');
    process.env.FORGE_SECRET_KEY = 'present-secret';
    const store = new HarnessStore(dbPath);
    store.setProviderCredential('deepseek', { kind: 'api-key', apiKey: 'sk-live-9' });
    expect(store.countStrandedV2Credentials()).toBe(0);
    delete process.env.FORGE_SECRET_KEY;
    expect(store.countStrandedV2Credentials()).toBe(1);
    store.close();
  });
});

describe('credentials:rotate CLI', () => {
  it('refuses to run without both secrets', async () => {
    await expect(
      execFileAsync(
        'node',
        ['--import', './scripts/lib/register-ts.mjs', 'scripts/credentials/rotate.mjs'],
        { env: { PATH: process.env.PATH, NODE_ENV: 'test', HARNESS_DATA: dir } },
      ),
    ).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining('needs both secrets') });
  });

  it('reports zero rotations on a fresh database', async () => {
    const { stdout } = await execFileAsync(
      'node',
      ['--import', './scripts/lib/register-ts.mjs', 'scripts/credentials/rotate.mjs'],
      {
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'test',
          HARNESS_DATA: path.join(dir, 'cli'),
          FORGE_PREVIOUS_SECRET_KEY: 'a',
          FORGE_SECRET_KEY: 'b',
        },
      },
    );
    expect(stdout).toContain('rotated 0 credential(s)');
  });
});
