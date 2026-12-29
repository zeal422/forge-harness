import type { ProviderPreset } from './types';
import { model } from './presets-shared';

/** Aggregators and gateways, including the two ZenMux protocol entries. */
export const AGGREGATOR_PRESETS: ProviderPreset[] = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    docsUrl: 'https://openrouter.ai/docs',
    envKeys: ['OPENROUTER_API_KEY'],
    models: [
      model('openrouter/auto', 'Auto (best available)', 2_000_000),
      model('openai/gpt-6.3-astra', 'GPT-6.3 Astra'),
      model('anthropic/claude-sonnet-5.6', 'Claude Sonnet 5.6'),
      model('google/gemini-4-carbon', 'Gemini 4 Carbon'),
      model('deepseek/deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash'),
      model('qwen/qwen4-35b-a3b', 'Qwen4 35B A3B'),
      model('z-ai/glm-5.4', 'GLM-5.4'),
      model('moonshotai/kimi-k3.2-flash', 'Kimi K3.2 Flash'),
    ],
    defaultModel: 'openrouter/auto',
    authMethods: ['api-key', 'oauth'],
    requiresAuth: true,
    oauth: {
      flow: 'redirect',
      authorizeUrl: 'https://openrouter.ai/auth',
      tokenUrl: 'https://openrouter.ai/api/v1/auth/keys',
      tokenRequestFormat: 'json',
      notes:
        'Sign in with OpenRouter; Forge exchanges the returned code for an API key stored as the provider credential.',
    },
  },

  {
    id: 'vercel',
    label: 'Vercel AI Gateway',
    kind: 'openai-compatible',
    baseUrl: 'https://ai-gateway.vercel.sh/v1',
    docsUrl: 'https://vercel.com/docs/ai-gateway',
    envKeys: ['AI_GATEWAY_API_KEY'],
    models: [
      model('openai/gpt-6.2-sol', 'GPT-6.2 Sol'),
      model('openai/gpt-6.3-astra', 'GPT-6.3 Astra'),
      model('anthropic/claude-sonnet-5.6', 'Claude Sonnet 5.6'),
      model('google/gemini-4-carbon', 'Gemini 4 Carbon'),
      model('deepseek/deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash'),
      model('alibaba/qwen4-max', 'Qwen4 Max'),
    ],
    defaultModel: 'openai/gpt-6.2-sol',
    authMethods: ['api-key'],
    requiresAuth: true,
  },

  {
    id: 'huggingface',
    label: 'Hugging Face Router',
    kind: 'openai-compatible',
    baseUrl: 'https://router.huggingface.co/v1',
    docsUrl: 'https://huggingface.co/docs/inference-providers',
    envKeys: ['HF_TOKEN', 'HUGGINGFACE_API_KEY'],
    models: [
      model('deepseek-ai/DeepSeek-V4.1-Flash-1214', 'DeepSeek V4.1 Flash'),
      model('moonshotai/Kimi-K3.1-Pro', 'Kimi K3.1 Pro'),
      model('zai-org/GLM-5.4', 'GLM-5.4'),
      model('Qwen/Qwen3.8-27B', 'Qwen3.8 27B'),
    ],
    defaultModel: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
    authMethods: ['api-key'],
    requiresAuth: true,
  },

  {
    id: 'zenmux',
    label: 'ZenMux',
    kind: 'openai-compatible',
    baseUrl: 'https://zenmux.ai/api/v1',
    docsUrl: 'https://zenmux.ai/docs/guide/quickstart.html',
    envKeys: ['ZENMUX_API_KEY'],
    envKeyGroup: 'zenmux',
    models: [
      model('deepseek/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'),
      model('z-ai/glm-5.4', 'GLM-5.4'),
      model('anthropic/claude-sonnet-5.6', 'Claude Sonnet 5.6'),
      model('google/gemini-4-carbon', 'Gemini 4 Carbon'),
      model('openai/gpt-6.2-sol', 'GPT-6.2 Sol'),
    ],
    defaultModel: 'deepseek/deepseek-v4.1-flash',
    authMethods: ['api-key'],
    requiresAuth: true,
  },

  {
    id: 'zenmux-anthropic',
    label: 'ZenMux (Anthropic protocol)',
    kind: 'anthropic',
    baseUrl: 'https://zenmux.ai/api/anthropic',
    docsUrl: 'https://zenmux.ai/docs/guide/quickstart.html',
    envKeys: ['ZENMUX_API_KEY'],
    envKeyGroup: 'zenmux',
    models: [
      model('deepseek/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'),
      model('z-ai/glm-5.4', 'GLM-5.4'),
      model('anthropic/claude-sonnet-5.6', 'Claude Sonnet 5.6'),
      model('openai/gpt-6.2-sol', 'GPT-6.2 Sol'),
    ],
    defaultModel: 'anthropic/claude-sonnet-5.6',
    authMethods: ['api-key'],
    requiresAuth: true,
    modelsUrl: null,
  },
];
