import { afterEach, describe, expect, it } from 'vitest';
import { GET } from '@/app/api/health/route';
import { SCHEMA_VERSION } from '@/lib/db/schema';

afterEach(() => {
  delete process.env.FORGE_ACCESS_TOKEN;
  delete process.env.FORGE_SECRET_KEY;
});

async function fetchHealth() {
  const response = await GET();
  return (await response.json()) as Record<string, unknown>;
}

describe('health endpoint', () => {
  it('reports gate and secret as booleans without leaking their values', async () => {
    process.env.FORGE_ACCESS_TOKEN = 'super-secret-token';
    process.env.FORGE_SECRET_KEY = 'super-secret-key';
    const health = await fetchHealth();
    expect(health.gate).toBe(true);
    expect(health.secret).toBe(true);
    const serialized = JSON.stringify(health);
    expect(serialized).not.toContain('super-secret-token');
    expect(serialized).not.toContain('super-secret-key');
  });

  it('reports gate and secret as off when unset', async () => {
    delete process.env.FORGE_ACCESS_TOKEN;
    delete process.env.FORGE_SECRET_KEY;
    const health = await fetchHealth();
    expect(health.gate).toBe(false);
    expect(health.secret).toBe(false);
  });

  it('reports database, schema and sweeper health', async () => {
    const health = await fetchHealth();
    expect(health.db).toBe(true);
    expect(health.schemaVersion).toBe(SCHEMA_VERSION);
    expect(health.schemaApplied).toBe(SCHEMA_VERSION);
    expect(health.sweeper).toBe(true);
    expect(health.strandedCredentials).toBe(0);
    expect(typeof health.timestamp).toBe('string');
  });
});
