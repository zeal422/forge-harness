import { describe, expect, it } from 'vitest';
import { normalizeImportedSessionFields } from '@/lib/import-normalization';

describe('normalizeImportedSessionFields', () => {
  it('caps hosted metadata and forces auto', () => {
    const result = normalizeImportedSessionFields(
      {
        model: 'm'.repeat(200),
        providerId: 'p'.repeat(100),
        permissionMode: 'plan',
        systemPrompt: 's'.repeat(21_000),
      },
      true,
    );
    expect(result.model).toHaveLength(120);
    expect(result.providerId).toHaveLength(60);
    expect(result.permissionMode).toBe('auto');
    expect(result.systemPrompt).toHaveLength(20_000);
  });

  it('caps local metadata to the same schema maxima and keeps the local mode', () => {
    const result = normalizeImportedSessionFields(
      {
        model: 'm'.repeat(200),
        providerId: 'p'.repeat(100),
        permissionMode: 'plan',
        systemPrompt: 's'.repeat(21_000),
      },
      false,
    );
    expect(result.model).toHaveLength(120);
    expect(result.providerId).toHaveLength(60);
    expect(result.permissionMode).toBe('plan');
    expect(result.systemPrompt).toHaveLength(20_000);
  });

  it('drops blank or non-string model and provider in both deployments', () => {
    for (const hosted of [true, false]) {
      const blank = normalizeImportedSessionFields(
        { model: '  ', providerId: '', permissionMode: 'auto', systemPrompt: '' },
        hosted,
      );
      expect(blank.model).toBeUndefined();
      expect(blank.providerId).toBeUndefined();
      expect(blank.systemPrompt).toBe('');

      const wrongTypes = normalizeImportedSessionFields(
        { model: 42, providerId: null, permissionMode: 'bogus', systemPrompt: 7 },
        hosted,
      );
      expect(wrongTypes.model).toBeUndefined();
      expect(wrongTypes.providerId).toBeUndefined();
      expect(wrongTypes.systemPrompt).toBeNull();
      expect(wrongTypes.permissionMode).toBe(hosted ? 'auto' : undefined);
    }
  });

  it('defaults missing fields per deployment', () => {
    const hosted = normalizeImportedSessionFields({}, true);
    expect(hosted.model).toBeUndefined();
    expect(hosted.providerId).toBeUndefined();
    expect(hosted.permissionMode).toBe('auto');
    expect(hosted.systemPrompt).toBeNull();

    const local = normalizeImportedSessionFields({}, false);
    expect(local.model).toBeUndefined();
    expect(local.providerId).toBeUndefined();
    expect(local.permissionMode).toBeUndefined();
    expect(local.systemPrompt).toBeNull();
  });
});
