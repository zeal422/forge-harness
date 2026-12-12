import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from '../db';

const VERSION_V1 = 'v1';
const VERSION_V2 = 'v2';
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;

let cachedLegacyKey: Buffer | null = null;

/** v1 keys: SHA-256 of the operator secret, or the generated file key. */
function legacyKeyFromEnv(): Buffer | null {
  const secret = process.env.FORGE_SECRET_KEY;
  if (!secret) return null;
  return createHash('sha256').update(secret).digest();
}

function keyFromFile(): Buffer {
  const dir = resolveDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '.secret');
  if (fs.existsSync(file)) {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(existing)) {
      return Buffer.from(existing, 'hex');
    }
  }
  const generated = randomBytes(32).toString('hex');
  // Write through a temp file + rename so two processes booting at once can
  // never interleave half-written keys into the same file.
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, `${generated}\n`, { mode: 0o600 });
  try {
    fs.renameSync(temp, file);
  } catch {
    // Another process won the race; its key is already in place.
    fs.rmSync(temp, { force: true });
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(existing)) {
      return Buffer.from(existing, 'hex');
    }
  }
  return Buffer.from(generated, 'hex');
}

function getLegacyKey(): Buffer {
  if (!cachedLegacyKey) {
    cachedLegacyKey = legacyKeyFromEnv() ?? keyFromFile();
  }
  return cachedLegacyKey;
}

/** v2 keys: scrypt over the operator secret with a per-credential salt. */
function deriveKey(secret: string, salt: Buffer): Buffer {
  return scryptSync(secret, salt, KEY_LENGTH);
}

/** Exposed for tests so each suite can use an isolated key. */
export function resetCryptoCache(): void {
  cachedLegacyKey = null;
}

function seal(key: Buffer, value: unknown): { iv: Buffer; tag: Buffer; ciphertext: Buffer } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ciphertext };
}

function open<T>(key: Buffer, ivPart: string, tagPart: string, dataPart: string): T {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivPart, 'base64'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(dataPart, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString('utf8')) as T;
}

/** Seals a value as a v2 payload under an explicit operator secret. */
export function encryptJsonWithSecret(secret: string, value: unknown): string {
  // A fresh random salt per credential means cracking one row never helps
  // with another, and scrypt makes each guess expensive.
  const salt = randomBytes(SALT_LENGTH);
  const { iv, tag, ciphertext } = seal(deriveKey(secret, salt), value);
  return [
    VERSION_V2,
    salt.toString('base64'),
    iv.toString('base64'),
    tag.toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

/** Opens a v2 payload sealed under an explicit operator secret. */
export function decryptJsonWithSecret<T>(secret: string, payload: string): T {
  const parts = payload.split(':');
  if (parts[0] !== VERSION_V2) {
    throw new Error('Not a v2 encrypted payload.');
  }
  const [, saltPart, ivPart, tagPart, dataPart] = parts;
  if (!saltPart || !ivPart || !tagPart || !dataPart) {
    throw new Error('Invalid encrypted payload.');
  }
  return open(deriveKey(secret, Buffer.from(saltPart, 'base64')), ivPart, tagPart, dataPart);
}

export function encryptJson(value: unknown): string {
  const secret = process.env.FORGE_SECRET_KEY;
  if (secret) return encryptJsonWithSecret(secret, value);
  // No operator secret configured: seal under the generated file key (v1).
  // Deliberately not the scrypt path — scrypt exists to slow brute force of a
  // weak human-chosen secret, while the file key is 32 random bytes, so it
  // would add CPU per credential operation without adding any entropy. Rows
  // stay readable either way because decryptJson dispatches on the version
  // prefix, so setting FORGE_SECRET_KEY later never orphans old credentials.
  // The reverse direction is asymmetric: v2 rows are bound to
  // FORGE_SECRET_KEY itself, so removing or rotating the secret later leaves
  // them undecryptable until the same secret returns or the credential is
  // re-entered.
  const { iv, tag, ciphertext } = seal(getLegacyKey(), value);
  return [
    VERSION_V1,
    iv.toString('base64'),
    tag.toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

export function decryptJson<T>(payload: string): T {
  const parts = payload.split(':');
  if (parts[0] === VERSION_V2) {
    const [, saltPart, ivPart, tagPart, dataPart] = parts;
    if (!saltPart || !ivPart || !tagPart || !dataPart) {
      throw new Error('Invalid encrypted payload.');
    }
    const secret = process.env.FORGE_SECRET_KEY;
    if (!secret) {
      throw new Error('FORGE_SECRET_KEY is required to decrypt this credential.');
    }
    return decryptJsonWithSecret<T>(secret, payload);
  }
  if (parts[0] === VERSION_V1) {
    const [, ivPart, tagPart, dataPart] = parts;
    if (!ivPart || !tagPart || !dataPart) {
      throw new Error('Invalid encrypted payload.');
    }
    try {
      return open(getLegacyKey(), ivPart, tagPart, dataPart);
    } catch (error) {
      // A v1 row sealed under the generated file key must stay readable after
      // an env secret is configured later, when the legacy key above resolves
      // to the SHA-256 of that secret instead. Try the file key before giving up.
      const fileKey = keyFromFile();
      if (fileKey.equals(getLegacyKey())) throw error;
      return open(fileKey, ivPart, tagPart, dataPart);
    }
  }
  throw new Error('Invalid encrypted payload.');
}

export function maskSecret(secret: string | null | undefined): string | null {
  if (!secret) return null;
  if (secret.length <= 8) return '••••';
  return `${secret.slice(0, 4)}…${secret.slice(-4)}`;
}
