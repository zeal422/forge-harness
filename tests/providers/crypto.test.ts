import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decryptJson,
  decryptJsonWithSecret,
  encryptJson,
  maskSecret,
  resetCryptoCache,
} from '@/lib/providers/crypto';

beforeEach(() => {
  resetCryptoCache();
});

describe('provider credential crypto', () => {
  it('round-trips JSON payloads', () => {
    const payload = { kind: 'api-key', apiKey: 'sk-test-1234567890' };
    const encrypted = encryptJson(payload);
    expect(encrypted).toMatch(/^v1:/);
    expect(decryptJson<typeof payload>(encrypted)).toEqual(payload);
  });

  it('produces different ciphertext for the same plaintext', () => {
    const a = encryptJson({ value: 1 });
    const b = encryptJson({ value: 1 });
    expect(a).not.toBe(b);
  });

  it('rejects tampered payloads', () => {
    const encrypted = encryptJson({ secret: true });
    const tampered = `${encrypted.slice(0, -4)}AAAA`;
    expect(() => decryptJson(tampered)).toThrow();
  });

  it('rejects unknown payload versions', () => {
    expect(() => decryptJson('v9:a:b:c')).toThrow(/Invalid encrypted payload/);
  });

  it('rejects truncated payloads for every version', () => {
    expect(() => decryptJson('v2:salt-only')).toThrow(/Invalid encrypted payload/);
    expect(() => decryptJson('v1:iv:tag')).toThrow(/Invalid encrypted payload/);
    expect(() => decryptJson('nonsense')).toThrow(/Invalid encrypted payload/);
  });

  it('recovers the key from disk when another process wins the key-file race', () => {
    const existing = randomBytes(32).toString('hex');
    const existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw new Error('EEXIST: another process installed the key first');
    });
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(() => undefined);
    const readSpy = vi.spyOn(fs, 'readFileSync').mockReturnValue(`${existing}\n`);
    try {
      const payload = { kind: 'api-key', apiKey: 'sk-race' };
      const encrypted = encryptJson(payload);
      expect(encrypted).toMatch(/^v1:/);
      // linkSync threw, the temp file was cleaned up, and the winner's key
      // was read back and used, so decryption round-trips with that key.
      expect(linkSpy).toHaveBeenCalledTimes(1);
      expect(rmSpy).toHaveBeenCalledTimes(1);
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(decryptJson<typeof payload>(encrypted)).toEqual(payload);
    } finally {
      existsSpy.mockRestore();
      writeSpy.mockRestore();
      linkSpy.mockRestore();
      rmSpy.mockRestore();
      readSpy.mockRestore();
      resetCryptoCache();
    }
  });

  it('persists the generated key when the lost race leaves no key file behind', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-crypto-persist-'));
    const originalData = process.env.HARNESS_DATA;
    process.env.HARNESS_DATA = dir;
    resetCryptoCache();
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
      throw new Error('EEXIST: simulated lost race');
    });
    try {
      const payload = { kind: 'api-key', apiKey: 'sk-persisted' };
      const encrypted = encryptJson(payload);
      expect(encrypted).toMatch(/^v1:/);
      // The generated key was created exclusively after the failed link, so
      // a fresh read after cache reset decrypts what the race produced.
      resetCryptoCache();
      expect(decryptJson<typeof payload>(encrypted)).toEqual(payload);
      expect(fs.readFileSync(path.join(dir, '.secret'), 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/i);
    } finally {
      linkSpy.mockRestore();
      resetCryptoCache();
      if (originalData === undefined) delete process.env.HARNESS_DATA;
      else process.env.HARNESS_DATA = originalData;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite an existing invalid key file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-crypto-invalid-'));
    const originalData = process.env.HARNESS_DATA;
    process.env.HARNESS_DATA = dir;
    resetCryptoCache();
    const keyPath = path.join(dir, '.secret');
    fs.writeFileSync(keyPath, 'not-a-valid-key\n');
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(() => encryptJson({ kind: 'api-key', apiKey: 'sk-invalid-existing' })).toThrow(
        /invalid key; refusing to overwrite/,
      );
      expect(fs.readFileSync(keyPath, 'utf8')).toBe('not-a-valid-key\n');
    } finally {
      stderrSpy.mockRestore();
      resetCryptoCache();
      if (originalData === undefined) delete process.env.HARNESS_DATA;
      else process.env.HARNESS_DATA = originalData;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('propagates a non-ENOENT reread error instead of overwriting the key file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-crypto-eacces-'));
    const originalData = process.env.HARNESS_DATA;
    process.env.HARNESS_DATA = dir;
    resetCryptoCache();
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
      throw new Error('EEXIST: simulated lost race');
    });
    const realRead = fs.readFileSync;
    let reads = 0;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: unknown[]) => {
      reads += 1;
      if (reads === 1) {
        const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      }
      return (realRead as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.readFileSync);
    try {
      expect(() => encryptJson({ kind: 'api-key', apiKey: 'sk-eacces' })).toThrow(/EACCES/);
    } finally {
      linkSpy.mockRestore();
      readSpy.mockRestore();
      resetCryptoCache();
      if (originalData === undefined) delete process.env.HARNESS_DATA;
      else process.env.HARNESS_DATA = originalData;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adopts a competing key installed while the loser persists its generated key', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-crypto-wx-'));
    const originalData = process.env.HARNESS_DATA;
    process.env.HARNESS_DATA = dir;
    resetCryptoCache();
    const competitorHex = 'a'.repeat(64);
    const keyPath = path.join(dir, '.secret');
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
      throw new Error('EEXIST: simulated lost race');
    });
    const realRead = fs.readFileSync;
    const realWrite = fs.writeFileSync;
    let reads = 0;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: unknown[]) => {
      reads += 1;
      if (reads === 1) {
        const error = new Error('ENOENT: no such file') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return (realRead as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.readFileSync);
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((
      target: fs.PathLike,
      data: string,
      options?: fs.WriteFileOptions & { flag?: string },
    ) => {
      if (options?.flag === 'wx') {
        (realWrite as (...a: unknown[]) => void).call(fs, target, `${competitorHex}\n`);
        const error = new Error('EEXIST: competitor installed first') as NodeJS.ErrnoException;
        error.code = 'EEXIST';
        throw error;
      }
      return (realWrite as (...a: unknown[]) => unknown).call(fs, target, data, options);
    }) as typeof fs.writeFileSync);
    try {
      const payload = { kind: 'api-key', apiKey: 'sk-competitor' };
      const encrypted = encryptJson(payload);
      // Reset the cache so decryption must use the persisted competitor
      // key from disk, not the key cached during encryption.
      resetCryptoCache();
      expect(decryptJson<typeof payload>(encrypted)).toEqual(payload);
      expect(fs.readFileSync(keyPath, 'utf8').trim()).toBe(competitorHex);
    } finally {
      linkSpy.mockRestore();
      readSpy.mockRestore();
      writeSpy.mockRestore();
      resetCryptoCache();
      if (originalData === undefined) delete process.env.HARNESS_DATA;
      else process.env.HARNESS_DATA = originalData;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to seal when the exclusive-create winner left an invalid key', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-crypto-wx-invalid-'));
    const originalData = process.env.HARNESS_DATA;
    process.env.HARNESS_DATA = dir;
    resetCryptoCache();
    const keyPath = path.join(dir, '.secret');
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
      throw new Error('EEXIST: simulated lost race');
    });
    const realRead = fs.readFileSync;
    const realWrite = fs.writeFileSync;
    let reads = 0;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: unknown[]) => {
      reads += 1;
      if (reads === 1) {
        const error = new Error('ENOENT: no such file') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return (realRead as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.readFileSync);
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((
      target: fs.PathLike,
      data: string,
      options?: fs.WriteFileOptions & { flag?: string },
    ) => {
      if (options?.flag === 'wx') {
        (realWrite as (...a: unknown[]) => void).call(fs, target, 'not-a-valid-key\n');
        const error = new Error('EEXIST: competitor installed first') as NodeJS.ErrnoException;
        error.code = 'EEXIST';
        throw error;
      }
      return (realWrite as (...a: unknown[]) => unknown).call(fs, target, data, options);
    }) as typeof fs.writeFileSync);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(() => encryptJson({ kind: 'api-key', apiKey: 'sk-wx-invalid' })).toThrow(
        /Could not persist/,
      );
      expect(fs.readFileSync(keyPath, 'utf8')).toBe('not-a-valid-key\n');
    } finally {
      linkSpy.mockRestore();
      readSpy.mockRestore();
      writeSpy.mockRestore();
      stderrSpy.mockRestore();
      resetCryptoCache();
      if (originalData === undefined) delete process.env.HARNESS_DATA;
      else process.env.HARNESS_DATA = originalData;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to seal when the generated key cannot be persisted after a lost race', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-crypto-warn-'));
    const originalData = process.env.HARNESS_DATA;
    process.env.HARNESS_DATA = dir;
    resetCryptoCache();
    const realWrite = fs.writeFileSync;
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw new Error('EEXIST: simulated lost race');
    });
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((
      target: fs.PathLike,
      data: string,
      options?: fs.WriteFileOptions,
    ) => {
      if (String(target).endsWith('.tmp')) {
        return (realWrite as (...args: unknown[]) => void).call(fs, target, data, options);
      }
      const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      throw error;
    }) as typeof fs.writeFileSync);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(() => encryptJson({ kind: 'api-key', apiKey: 'sk-unpersisted' })).toThrow(
        /Could not persist/,
      );
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('could not persist'));
    } finally {
      linkSpy.mockRestore();
      writeSpy.mockRestore();
      stderrSpy.mockRestore();
      resetCryptoCache();
      if (originalData === undefined) delete process.env.HARNESS_DATA;
      else process.env.HARNESS_DATA = originalData;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses a salted scrypt key for env-derived credentials', () => {
    process.env.FORGE_SECRET_KEY = 'test-secret';
    resetCryptoCache();
    const encrypted = encryptJson({ kind: 'api-key', apiKey: 'sk-test' });
    expect(encrypted).toMatch(/^v2:/);
    expect(decryptJson(encrypted)).toEqual({ kind: 'api-key', apiKey: 'sk-test' });
    delete process.env.FORGE_SECRET_KEY;
    resetCryptoCache();
  });

  it('still decrypts legacy v1 rows created with the SHA-256 env key', () => {
    process.env.FORGE_SECRET_KEY = 'legacy-secret';
    resetCryptoCache();
    const key = createHash('sha256').update('legacy-secret').digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify({ legacy: true }), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const payload = [
      'v1',
      iv.toString('base64'),
      cipher.getAuthTag().toString('base64'),
      ciphertext.toString('base64'),
    ].join(':');
    expect(decryptJson(payload)).toEqual({ legacy: true });
    delete process.env.FORGE_SECRET_KEY;
    resetCryptoCache();
  });

  it('still decrypts file-key v1 rows after an env secret is set later', () => {
    delete process.env.FORGE_SECRET_KEY;
    resetCryptoCache();
    const payload = { kind: 'api-key', apiKey: 'sk-file-key' };
    const encrypted = encryptJson(payload);
    expect(encrypted).toMatch(/^v1:/);
    process.env.FORGE_SECRET_KEY = 'later-secret';
    resetCryptoCache();
    expect(decryptJson<typeof payload>(encrypted)).toEqual(payload);
    delete process.env.FORGE_SECRET_KEY;
    resetCryptoCache();
  });

  it('refuses v2 payloads when the env secret is missing', () => {
    process.env.FORGE_SECRET_KEY = 'test-secret';
    resetCryptoCache();
    const encrypted = encryptJson({ secret: true });
    delete process.env.FORGE_SECRET_KEY;
    expect(() => decryptJson(encrypted)).toThrow(/FORGE_SECRET_KEY/);
    resetCryptoCache();
  });

  it('rejects non-v2 payloads and truncated v2 payloads when decrypting with a secret', () => {
    expect(() => decryptJsonWithSecret('s'.repeat(32), 'v1:abc:def:ghi')).toThrow(/Not a v2/);
    expect(() => decryptJsonWithSecret('s'.repeat(32), 'v2:salt-only')).toThrow(
      /Invalid encrypted payload/,
    );
  });

  it('refuses to overwrite invalid hex left by a race winner', () => {
    const existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw new Error('EEXIST: another process installed the key first');
    });
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(() => undefined);
    const readSpy = vi.spyOn(fs, 'readFileSync').mockReturnValue('not-a-valid-key\n');
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(() => encryptJson({ kind: 'api-key', apiKey: 'sk-race-invalid' })).toThrow(
        /invalid key; refusing to overwrite/,
      );
      expect(linkSpy).toHaveBeenCalledTimes(1);
      expect(readSpy).toHaveBeenCalledTimes(1);
      // No direct write to the key file happened: only the temp write ran.
      expect(writeSpy).toHaveBeenCalledTimes(1);
    } finally {
      existsSpy.mockRestore();
      writeSpy.mockRestore();
      linkSpy.mockRestore();
      rmSpy.mockRestore();
      readSpy.mockRestore();
      stderrSpy.mockRestore();
      resetCryptoCache();
    }
  });

  it('masks secrets for display', () => {
    expect(maskSecret('sk-1234567890abcdef')).toBe('sk-1…cdef');
    expect(maskSecret('short')).toBe('••••');
    expect(maskSecret('')).toBeNull();
    expect(maskSecret(null)).toBeNull();
    expect(maskSecret(undefined)).toBeNull();
  });
});
