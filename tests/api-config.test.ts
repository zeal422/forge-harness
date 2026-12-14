import { afterEach, describe, expect, it } from 'vitest';
import { GET } from '@/app/api/config/route';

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

describe('GET /api/config deployment limits', () => {
  it('exposes the effective limits under the predicate', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await GET();
    const body = (await res.json()) as {
      messageBodyLimitBytes?: number;
      importBodyLimitBytes?: number;
    };
    expect(body.messageBodyLimitBytes).toBe(4_000_000);
    expect(body.importBodyLimitBytes).toBe(4_000_000);
  });

  it('offers only auto permission mode under the predicate', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await GET();
    const body = (await res.json()) as { permissionModes?: string[] };
    expect(body.permissionModes).toEqual(['auto']);
  });

  it('exposes the local limits without the predicate', async () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const res = await GET();
    const body = (await res.json()) as {
      messageBodyLimitBytes?: number;
      importBodyLimitBytes?: number;
      permissionModes?: string[];
    };
    expect(body.permissionModes).toEqual(['auto', 'default', 'plan']);
    expect(body.messageBodyLimitBytes).toBe(12_000_000);
    expect(body.importBodyLimitBytes).toBe(32 * 1024 * 1024);
  });
});
