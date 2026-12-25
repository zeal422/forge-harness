import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiError, json } from '@/lib/api';

const appApiDir = fileURLToPath(new URL('../app/api', import.meta.url));

function listRouteFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listRouteFiles(full));
    else if (entry.name === 'route.ts') found.push(full);
  }
  return found.sort();
}

describe('api route durations', () => {
  it('pins maxDuration 300 on every api route', async () => {
    const files = listRouteFiles(appApiDir);
    // The loop below checks every route; pinning the inventory size here
    // would fail before the maxDuration contract ever runs.
    expect(files.length).toBeGreaterThan(0);
    const rootDir = path.resolve(appApiDir, '..', '..');
    for (const file of files) {
      const specifier = `@/${path.relative(rootDir, file).replace(/\\/g, '/').replace(/\.ts$/, '')}`;
      const mod = (await import(/* @vite-ignore */ specifier)) as { maxDuration?: unknown };
      expect(mod.maxDuration, `${specifier} should pin maxDuration`).toBe(300);
    }
  });
});

describe('boot id response header', () => {
  const KEYS = ['VERCEL', 'VERCEL_ENV'] as const;
  let saved: Array<{ key: (typeof KEYS)[number]; value: string | undefined; present: boolean }> =
    [];

  function setEnv(overrides: Partial<Record<(typeof KEYS)[number], string | undefined>>): void {
    if (saved.length === 0) {
      saved = KEYS.map((key) => ({ key, value: process.env[key], present: key in process.env }));
    }
    for (const key of KEYS) {
      const next = overrides[key];
      if (next === undefined) delete process.env[key];
      else process.env[key] = next;
    }
  }

  afterEach(() => {
    for (const { key, value, present } of saved) {
      if (present) process.env[key] = value;
      else delete process.env[key];
    }
    saved = [];
  });

  it('stamps json and apiError responses under the predicate', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const ok = json({ ok: true });
    const bootId = ok.headers.get('x-forge-boot-id');
    expect(bootId).toBeTruthy();
    const notFound = apiError('Session not found.', 404);
    expect(notFound.headers.get('x-forge-boot-id')).toBe(bootId);
  });

  it('merges caller headers with the boot id under the predicate', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = json({ ok: true }, { headers: { 'x-custom': 'yes' } });
    expect(res.headers.get('x-custom')).toBe('yes');
    expect(res.headers.get('x-forge-boot-id')).toBeTruthy();
  });

  it('includes a structured code only when supplied, keeping boot id and headers', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const coded = apiError('gone', 404, { 'x-custom': 'yes' }, 'interaction-not-found');
    expect(coded.headers.get('x-custom')).toBe('yes');
    expect(coded.headers.get('x-forge-boot-id')).toBeTruthy();
    await expect(coded.json()).resolves.toEqual({ error: 'gone', code: 'interaction-not-found' });
    const plain = apiError('gone', 404);
    await expect(plain.json()).resolves.toEqual({ error: 'gone' });
  });

  it('leaves headers untouched without the predicate', () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    expect(json({ ok: true }).headers.get('x-forge-boot-id')).toBeNull();
    expect(apiError('nope', 404).headers.get('x-forge-boot-id')).toBeNull();
  });
});
