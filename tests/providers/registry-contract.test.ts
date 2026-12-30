import { describe, expect, it } from 'vitest';
import {
  PROVIDER_PRESETS,
  listProviderPresets,
  providerKind,
  requireProviderPreset,
} from '@/lib/providers/registry';
import { assertProviderPresets, validateProviderPresets } from '@/lib/providers/validate';
import type { ProviderPreset } from '@/lib/providers/types';

function preset(overrides: Partial<ProviderPreset> = {}): ProviderPreset {
  return {
    ...PROVIDER_PRESETS[0]!,
    models: [{ id: 'model-a', label: 'Model A' }],
    defaultModel: 'model-a',
    envKeys: ['TEST_PROVIDER_KEY'],
    authMethods: ['api-key'],
    oauth: undefined,
    ...overrides,
  };
}

describe('provider catalog contract', () => {
  it('ships a valid catalog', () => {
    expect(validateProviderPresets()).toEqual([]);
    expect(() => assertProviderPresets()).not.toThrow();
  });

  it('exposes every preset through the lookup helpers', () => {
    for (const entry of listProviderPresets()) {
      expect(requireProviderPreset(entry.id)).toBe(entry);
      expect(providerKind(entry.id)).toBe(entry.kind);
    }
    expect(listProviderPresets()).toHaveLength(PROVIDER_PRESETS.length);
  });

  it('supports every advertised wire protocol', () => {
    const kinds = new Set(PROVIDER_PRESETS.map((entry) => entry.kind));
    expect([...kinds].sort()).toEqual(['anthropic', 'openai-compatible', 'responses']);
  });

  it('pins the NVIDIA NIM model list to the callable chat models', () => {
    const nvidia = requireProviderPreset('nvidia');
    expect(nvidia.models).toEqual([
      { id: 'moonshotai/kimi-k3.1-pro', label: 'Kimi K3.1 Pro' },
      { id: 'qwen/qwen4-35b-a3b', label: 'Qwen4 35B A3B' },
      { id: 'z-ai/glm-5.3-flash', label: 'GLM-5.3 Flash' },
      { id: 'minimaxai/minimax-m3.1-flash', label: 'MiniMax M3.1 Flash' },
      { id: 'google/gemma-3-12b-it', label: 'Gemma 3 12B IT' },
      { id: 'nvidia/nemotron-3.5-super-vl-120b-a12b', label: 'Nemotron 3.5 Super VL 120B A12B' },
      { id: 'nvidia/nemotron-3.5-lightning-30b-a3b', label: 'Nemotron 3.5 Lightning 30B A3B' },
      { id: 'nvidia/nemotron-3.5-bolt-e4b', label: 'Nemotron 3.5 Bolt E4B' },
      { id: 'nvidia/nemotron-3-ultra-550b-a55b', label: 'Nemotron 3 Ultra 550B A55B' },
      {
        id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
        label: 'Nemotron 3 Nano Omni 30B A3B Reasoning',
      },
      { id: 'poolside/laguna-xs-2.1', label: 'Laguna XS 2.1' },
      { id: 'stepfun-ai/step-5-preview', label: 'Step 5 Preview' },
      { id: 'thinkingmachines/inkling-2-mini', label: 'Inkling 2 Mini' },
      { id: 'thinkingmachines/inkling-2-small', label: 'Inkling 2 Small' },
    ]);
    expect(nvidia.defaultModel).toBe('moonshotai/kimi-k3.1-pro');
    expect(nvidia.models.every((model) => model.contextWindow === undefined)).toBe(true);
  });

  it('catches duplicate ids', () => {
    const issues = validateProviderPresets([preset(), preset()]);
    expect(issues.map((issue) => issue.message)).toContain('duplicate provider id');
  });

  it('catches defaults that are not in the model list', () => {
    const issues = validateProviderPresets([preset({ defaultModel: 'missing' })]);
    expect(issues.map((issue) => issue.message)).toContain('defaultModel missing is not in models');
  });

  it('catches empty models and duplicate model ids', () => {
    expect(validateProviderPresets([preset({ models: [] })]).map((i) => i.message)).toContain(
      'has no models',
    );
    const duplicateModels = validateProviderPresets([
      preset({
        models: [
          { id: 'model-a', label: 'A' },
          { id: 'model-a', label: 'A again' },
        ],
      }),
    ]);
    expect(duplicateModels.map((i) => i.message)).toContain('duplicate model id model-a');
  });

  it('catches env keys shared by two providers', () => {
    const issues = validateProviderPresets([preset({ id: 'one' }), preset({ id: 'two' })]);
    expect(issues.map((issue) => issue.message)).toContain(
      'env key TEST_PROVIDER_KEY is already used by one',
    );
  });

  it('rejects malformed baseUrl shapes and allows local http endpoints', () => {
    for (const baseUrl of [
      'not-a-url',
      'ftp://example.com',
      'https://',
      'https://api.example.com/v1?x=1',
      'https://api.example.com/v1#frag',
      'https://user:pass@api.example.com/v1',
      'https://api.example.com/v1?',
      'https://api.example.com/v1#',
    ]) {
      const issues = validateProviderPresets([preset({ baseUrl })]);
      expect(
        issues.map((i) => i.message),
        baseUrl,
      ).toContain('baseUrl must be a valid http(s) URL');
    }
    const local = validateProviderPresets([preset({ baseUrl: 'http://localhost:11434/v1' })]);
    expect(local.map((i) => i.message)).not.toContain('baseUrl must be a valid http(s) URL');
    for (const baseUrl of ['https://api.example.com/v1%3F', 'https://api.example.com/v1%23']) {
      const encoded = validateProviderPresets([preset({ baseUrl })]);
      expect(
        encoded.map((i) => i.message),
        baseUrl,
      ).not.toContain('baseUrl must be a valid http(s) URL');
    }
  });

  it('treats whitespace variants of an env key as duplicates', () => {
    const issues = validateProviderPresets([
      preset({ id: 'one', envKeys: [' TEST_PROVIDER_KEY'] }),
      preset({ id: 'two', envKeys: ['TEST_PROVIDER_KEY '] }),
    ]);
    expect(issues.map((i) => i.message)).toContain(
      'env key TEST_PROVIDER_KEY is already used by one',
    );
  });

  it('catches OAuth advertised without a flow', () => {
    const issues = validateProviderPresets([preset({ authMethods: ['oauth'] })]);
    expect(issues.map((issue) => issue.message)).toContain(
      'advertises OAuth without an OAuth preset',
    );
  });

  it('rejects model ids with leading or trailing whitespace', () => {
    for (const modelId of [' model-a', 'model-a ', '\tmodel-a']) {
      const issues = validateProviderPresets([
        preset({
          models: [
            { id: 'model-a', label: 'A' },
            { id: modelId, label: 'B' },
          ],
        }),
      ]);
      expect(
        issues.map((i) => i.message),
        JSON.stringify(modelId),
      ).toContain(`model id ${JSON.stringify(modelId)} has leading or trailing whitespace`);
      expect(issues.map((i) => i.message)).not.toContain('defaultModel model-a is not in models');
    }
  });

  it('catches an OAuth flow that is not advertised in authMethods', () => {
    const issues = validateProviderPresets([
      preset({
        authMethods: ['api-key'],
        oauth: {
          authorizeUrl: 'https://example.com/authorize',
          tokenUrl: 'https://example.com/token',
          scope: 'read',
          clientIdEnv: 'TEST_OAUTH_CLIENT_ID',
          notes: '',
        },
      }),
    ]);
    expect(issues.map((issue) => issue.message)).toContain(
      'has an OAuth flow but does not advertise oauth',
    );
  });

  it('validates docsUrl and OAuth endpoints as https URLs with a hostname', () => {
    for (const docsUrl of ['https://', 'https://?x', 'http://example.com/docs']) {
      const issues = validateProviderPresets([preset({ docsUrl })]);
      expect(
        issues.map((i) => i.message),
        docsUrl,
      ).toContain('docsUrl must be a valid https URL');
    }
    const validDocs = validateProviderPresets([
      preset({ docsUrl: 'https://example.com/docs/guide?x=1#section' }),
    ]);
    expect(validDocs.map((i) => i.message)).not.toContain('docsUrl must be a valid https URL');

    const badOAuth = validateProviderPresets([
      preset({
        authMethods: ['oauth'],
        oauth: {
          authorizeUrl: 'https://',
          tokenUrl: 'https://?x',
          scope: 'read',
          clientIdEnv: 'TEST_OAUTH_CLIENT_ID',
          notes: '',
        },
      }),
    ]);
    expect(badOAuth.map((i) => i.message)).toContain(
      'OAuth authorizeUrl must be a valid https URL',
    );
    expect(badOAuth.map((i) => i.message)).toContain('OAuth tokenUrl must be a valid https URL');

    const goodOAuth = validateProviderPresets([
      preset({
        authMethods: ['api-key', 'oauth'],
        oauth: {
          authorizeUrl: 'https://example.com/oauth/authorize?prompt=consent',
          tokenUrl: 'https://example.com/oauth/token#frag',
          scope: 'read',
          clientIdEnv: 'TEST_OAUTH_CLIENT_ID',
          notes: '',
        },
      }),
    ]);
    expect(goodOAuth.map((i) => i.message)).not.toContain(
      'OAuth authorizeUrl must be a valid https URL',
    );
    expect(goodOAuth.map((i) => i.message)).not.toContain(
      'OAuth tokenUrl must be a valid https URL',
    );
  });

  it('catches malformed endpoints', () => {
    const issues = validateProviderPresets([
      preset({ baseUrl: 'https://api.example.com/v1/', docsUrl: 'http://example.com' }),
    ]);
    expect(issues.map((issue) => issue.message)).toContain('baseUrl must not end with a slash');
    expect(issues.map((issue) => issue.message)).toContain('docsUrl must be a valid https URL');
  });

  it('catches malformed ids, labels, models and OAuth metadata', () => {
    const issues = validateProviderPresets([
      preset({
        id: 'Bad_ID',
        kind: 'openai-compatible',
        label: ' ',
        baseUrl: '',
        docsUrl: 'https://example.com',
        models: [{ id: '', label: 'empty' }],
        defaultModel: 'nope',
        oauth: {
          authorizeUrl: 'http://example.com/authorize',
          tokenUrl: 'http://example.com/token',
          scope: 'read',
          clientIdEnv: '',
          notes: '',
        },
      }),
    ]);
    const messages = issues.map((issue) => issue.message);
    expect(messages).toContain('id must be lowercase kebab-case');
    expect(messages).toContain('label is empty');
    expect(messages).toContain('baseUrl is empty');
    expect(messages).toContain('has an empty model id');
    expect(messages).toContain('defaultModel nope is not in models');
    expect(messages).toContain('OAuth authorizeUrl must be a valid https URL');
    expect(messages).toContain('OAuth tokenUrl must be a valid https URL');
    expect(messages).toContain('OAuth must declare exactly one of clientId and clientIdEnv');
  });

  it('catches empty environment keys', () => {
    const issues = validateProviderPresets([preset({ envKeys: [''] })]);
    expect(issues.map((issue) => issue.message)).toContain('has an empty env key');
  });

  it('formats catalog issues through assertProviderPresets', () => {
    expect(() => assertProviderPresets([preset({ label: '  ' })])).toThrow(
      /- [a-z0-9-]+: label is empty/,
    );
  });

  it('catches auth requirements with no credential source', () => {
    const issues = validateProviderPresets([preset({ envKeys: [], requiresAuth: true })]);
    expect(issues.map((issue) => issue.message)).toContain(
      'requires auth but has no env key or OAuth flow',
    );
  });

  it('allows a shared env key only inside one declared group', () => {
    const shared = (id: string, group?: string) =>
      preset({ id, envKeys: ['SHARED_KEY'], envKeyGroup: group });
    expect(validateProviderPresets([shared('aaa', 'grp'), shared('bbb', 'grp')])).toEqual([]);
    expect(
      validateProviderPresets([shared('aaa'), shared('bbb')]).map((issue) => issue.message),
    ).toContain('env key SHARED_KEY is already used by aaa');
    expect(
      validateProviderPresets([shared('aaa', 'one'), shared('bbb', 'two')]).map(
        (issue) => issue.message,
      ),
    ).toContain('env key SHARED_KEY is already used by aaa');
    expect(
      validateProviderPresets([shared('aaa', 'one'), shared('bbb')]).map((issue) => issue.message),
    ).toContain('env key SHARED_KEY is already used by aaa');
    expect(
      validateProviderPresets([shared('aaa'), shared('bbb', 'one')]).map((issue) => issue.message),
    ).toContain('env key SHARED_KEY is already used by aaa');
  });

  it('enforces exactly one client id source except for client-less OpenRouter', () => {
    const oauthBase = {
      flow: 'redirect' as const,
      authorizeUrl: 'https://example.com/authorize',
      tokenUrl: 'https://example.com/token',
      notes: '',
    };
    const both = validateProviderPresets([
      preset({
        authMethods: ['oauth'],
        oauth: { ...oauthBase, clientId: 'built-in', clientIdEnv: 'SOME_ENV' },
      }),
    ]);
    expect(both.map((issue) => issue.message)).toContain(
      'OAuth must declare exactly one of clientId and clientIdEnv',
    );
    const neither = validateProviderPresets([
      preset({ authMethods: ['oauth'], oauth: { ...oauthBase } }),
    ]);
    expect(neither.map((issue) => issue.message)).toContain(
      'OAuth must declare exactly one of clientId and clientIdEnv',
    );
    const openrouter = validateProviderPresets([
      preset({ id: 'openrouter', authMethods: ['oauth'], oauth: { ...oauthBase } }),
    ]);
    expect(openrouter.map((issue) => issue.message)).not.toContain(
      'OAuth must declare exactly one of clientId and clientIdEnv',
    );
    const openrouterWithClient = validateProviderPresets([
      preset({
        id: 'openrouter',
        authMethods: ['oauth'],
        oauth: { ...oauthBase, clientId: 'built-in' },
      }),
    ]);
    expect(openrouterWithClient.map((issue) => issue.message)).toContain(
      'OpenRouter OAuth must declare neither clientId nor clientIdEnv',
    );
  });

  it('rejects authorizeUrl on device flows and malformed redirectUri values', () => {
    const device = validateProviderPresets([
      preset({
        authMethods: ['oauth'],
        oauth: {
          flow: 'device',
          deviceCodeUrl: 'https://example.com/device',
          authorizeUrl: 'https://example.com/authorize',
          tokenUrl: 'https://example.com/token',
          clientId: 'built-in',
          notes: '',
        },
      }),
    ]);
    expect(device.map((issue) => issue.message)).toContain(
      'device OAuth flow must not declare authorizeUrl',
    );
    const base = {
      flow: 'redirect' as const,
      authorizeUrl: 'https://example.com/authorize',
      tokenUrl: 'https://example.com/token',
      clientId: 'built-in',
      notes: '',
    };
    for (const redirectUri of ['not a url', 'ftp://example.com/callback', 'http://']) {
      const issues = validateProviderPresets([
        preset({ authMethods: ['oauth'], oauth: { ...base, redirectUri } }),
      ]);
      expect(
        issues.map((issue) => issue.message),
        redirectUri,
      ).toContain('OAuth redirectUri must be a valid http(s) URL');
    }
    const good = validateProviderPresets([
      preset({
        authMethods: ['oauth'],
        oauth: { ...base, redirectUri: 'http://localhost:1455/auth/callback' },
      }),
    ]);
    expect(good.map((issue) => issue.message)).not.toContain(
      'OAuth redirectUri must be a valid http(s) URL',
    );
  });

  it('requires flow-specific OAuth URLs', () => {
    const device = validateProviderPresets([
      preset({
        authMethods: ['oauth'],
        oauth: {
          flow: 'device',
          tokenUrl: 'https://example.com/token',
          clientId: 'built-in',
          notes: '',
        },
      }),
    ]);
    expect(device.map((issue) => issue.message)).toContain(
      'OAuth deviceCodeUrl must be a valid https URL',
    );
    const redirect = validateProviderPresets([
      preset({
        authMethods: ['oauth'],
        oauth: {
          flow: 'redirect',
          tokenUrl: 'https://example.com/token',
          clientId: 'built-in',
          notes: '',
        },
      }),
    ]);
    expect(redirect.map((issue) => issue.message)).toContain(
      'OAuth authorizeUrl must be a valid https URL',
    );
  });

  it('validates modelsUrl and static headers', () => {
    expect(validateProviderPresets([preset({ modelsUrl: null })])).toEqual([]);
    expect(
      validateProviderPresets([preset({ modelsUrl: 'http://example.com/models' })]).map(
        (issue) => issue.message,
      ),
    ).toContain('modelsUrl must be null or a valid https URL');
    expect(
      validateProviderPresets([preset({ headers: { Authorization: 'Bearer x' } })]).map(
        (issue) => issue.message,
      ),
    ).toContain('static header Authorization must not carry credentials');
    expect(
      validateProviderPresets([preset({ headers: { 'x-api-key': 'x' } })]).map(
        (issue) => issue.message,
      ),
    ).toContain('static header x-api-key must not carry credentials');
    expect(
      validateProviderPresets([preset({ headers: { 'X-Test': 'a\r\nb' } })]).map(
        (issue) => issue.message,
      ),
    ).toContain('static header X-Test contains CR/LF');
    expect(
      validateProviderPresets([preset({ headers: { '': 'value' } })]).map((issue) => issue.message),
    ).toContain('static header name is empty');
    expect(
      validateProviderPresets([preset({ headers: { '  ': 'value' } })]).map(
        (issue) => issue.message,
      ),
    ).toContain('static header name is empty');
  });
});
