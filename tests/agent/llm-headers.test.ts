import { describe, expect, it } from 'vitest';
import { providerRequestHeaders } from '@/lib/agent/llm/shared';
import { requireProviderPreset } from '@/lib/providers/registry';
import type { ProviderPreset } from '@/lib/providers/types';

describe('providerRequestHeaders', () => {
  it('applies defaults, then static overrides case-insensitively, then auth', () => {
    const preset = requireProviderPreset('github-copilot');
    const headers = providerRequestHeaders(preset, {
      kind: 'oauth',
      accessToken: 'copilot-token-123456',
    });
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['User-Agent']).toBe('GitHubCopilotChat/0.22.0');
    expect(Object.keys(headers).filter((name) => name.toLowerCase() === 'user-agent')).toHaveLength(
      1,
    );
    expect(headers.Authorization).toBe('Bearer copilot-token-123456');
    expect(headers).not.toHaveProperty('anthropic-version');
  });

  it('uses x-api-key for anthropic api-key auth and Bearer for oauth', () => {
    const anthropic = requireProviderPreset('anthropic');
    expect(
      providerRequestHeaders(anthropic, { kind: 'api-key', apiKey: 'sk-ant-123456' }),
    ).toMatchObject({
      'anthropic-version': '2023-06-01',
      'x-api-key': 'sk-ant-123456',
    });
    const oauth = providerRequestHeaders(anthropic, {
      kind: 'oauth',
      accessToken: 'oauth-token-123456',
    });
    expect(oauth.Authorization).toBe('Bearer oauth-token-123456');
    expect(oauth).not.toHaveProperty('x-api-key');
  });

  it('lets auth win over a forged static Authorization header', () => {
    const base = requireProviderPreset('deepseek');
    const preset: ProviderPreset = {
      ...base,
      headers: { authorization: 'Bearer forged-token', 'User-Agent': 'custom-agent' },
    };
    const headers = providerRequestHeaders(preset, {
      kind: 'api-key',
      apiKey: 'real-key-123456',
    });
    expect(headers.Authorization).toBe('Bearer real-key-123456');
    expect(
      Object.keys(headers).filter((name) => name.toLowerCase() === 'authorization'),
    ).toHaveLength(1);
    expect(headers['User-Agent']).toBe('custom-agent');
  });

  it('omits auth headers when no credential is present', () => {
    const headers = providerRequestHeaders(requireProviderPreset('ollama'), { kind: 'none' });
    expect(headers).not.toHaveProperty('Authorization');
    expect(headers).not.toHaveProperty('x-api-key');
    expect(headers['User-Agent']).toBe('forge-harness');
  });
});

describe('abortableSleep aborted entry', () => {
  it('rejects immediately with an already-aborted signal and resolves otherwise', async () => {
    const { abortableSleep } = await import('@/lib/agent/llm/shared');
    const controller = new AbortController();
    controller.abort();
    await expect(abortableSleep(10, controller.signal)).rejects.toThrow('Aborted');
    await expect(abortableSleep(1, new AbortController().signal)).resolves.toBeUndefined();
  });
});
