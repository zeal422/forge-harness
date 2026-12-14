import { afterEach, describe, expect, it } from 'vitest';
import { getBootId, isVercelDeployment } from '@/lib/deploy-target';

const KEYS = ['VERCEL', 'VERCEL_ENV'] as const;
let saved: Array<{ key: (typeof KEYS)[number]; value: string | undefined; present: boolean }> = [];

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

describe('isVercelDeployment', () => {
  it('is false when VERCEL is unset', () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    expect(isVercelDeployment()).toBe(false);
  });

  it('is true for production and preview, and when VERCEL_ENV is unset', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    expect(isVercelDeployment()).toBe(true);
    setEnv({ VERCEL: '1', VERCEL_ENV: 'preview' });
    expect(isVercelDeployment()).toBe(true);
    setEnv({ VERCEL: '1', VERCEL_ENV: undefined });
    expect(isVercelDeployment()).toBe(true);
  });

  it('is false under vercel dev', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'development' });
    expect(isVercelDeployment()).toBe(false);
  });
});

describe('getBootId', () => {
  it('returns one stable id for the process', () => {
    const first = getBootId();
    expect(first).toBeTruthy();
    expect(getBootId()).toBe(first);
    expect(globalThis.__forgeBootId).toBe(first);
  });

  it('honors an id already cached on globalThis', () => {
    const previous = globalThis.__forgeBootId;
    globalThis.__forgeBootId = 'preset-boot-id';
    try {
      expect(getBootId()).toBe('preset-boot-id');
    } finally {
      globalThis.__forgeBootId = previous;
    }
  });
});
