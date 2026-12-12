import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptJson, encryptJson, maskSecret, resetCryptoCache } from '@/lib/providers/crypto';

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
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('EEXIST: another process installed the key first');
    });
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(() => undefined);
    const readSpy = vi.spyOn(fs, 'readFileSync').mockReturnValue(`${existing}\n`);
    try {
      const payload = { kind: 'api-key', apiKey: 'sk-race' };
      const encrypted = encryptJson(payload);
      expect(encrypted).toMatch(/^v1:/);
      // renameSync threw, the temp file was cleaned up, and the winner's key
      // was read back and used, so decryption round-trips with that key.
      expect(renameSpy).toHaveBeenCalledTimes(1);
      expect(rmSpy).toHaveBeenCalledTimes(1);
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(decryptJson<typeof payload>(encrypted)).toEqual(payload);
    } finally {
      existsSpy.mockRestore();
      writeSpy.mockRestore();
      renameSpy.mockRestore();
      rmSpy.mockRestore();
      readSpy.mockRestore();
      resetCryptoCache();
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

  it('masks secrets for display', () => {
    expect(maskSecret('sk-1234567890abcdef')).toBe('sk-1…cdef');
    expect(maskSecret('short')).toBe('••••');
    expect(maskSecret('')).toBeNull();
    expect(maskSecret(null)).toBeNull();
    expect(maskSecret(undefined)).toBeNull();
  });
});
