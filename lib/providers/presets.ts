import type { ProviderModelSuggestion, ProviderPreset } from './types';

const model = (id: string, label: string, contextWindow?: number) =>
  contextWindow ? { id, label, contextWindow } : { id, label };

/**
 * Parses a comma-separated model list from the environment, falling back to a
 * single model id. Used by the custom endpoint preset so self-hosted servers
 * can expose the exact model ids they have loaded.
 */
function envModelList(raw: string | undefined, fallback: string): ProviderModelSuggestion[] {
  const ids = (raw ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return (ids.length > 0 ? ids : [fallback]).map((id) => model(id, id));
}

const CUSTOM_MODELS = envModelList(process.env.FORGE_CUSTOM_MODELS, 'gpt-4o-mini');

/**
 * The provider catalog. Pure data on purpose: adding a provider is a new object
 * here, and `registry.ts` owns lookup plus env overrides.
 */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  // ── Z.AI ──────────────────────────────────────────────────────────────────
  {
    id: 'zai',
    label: 'Z.AI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    docsUrl: 'https://docs.z.ai/',
    envKeys: ['ZAI_API_KEY'],
    models: [model('glm-4-plus', 'GLM-4 Plus', 128_000)],
    defaultModel: 'glm-4-plus',
    authMethods: ['api-key'],
    requiresAuth: true,
  },

  // ── First-party clouds ────────────────────────────────────────────────────
  {
    id: 'openai',
    label: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    docsUrl: 'https://platform.openai.com/docs',
    envKeys: ['OPENAI_API_KEY'],
    models: [
      model('gpt-4o', 'GPT-4o', 128_000),
      model('gpt-4o-mini', 'GPT-4o mini', 128_000),
      model('o4-mini', 'o4-mini', 200_000),
    ],
    defaultModel: 'gpt-4o-mini',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    docsUrl: 'https://docs.anthropic.com/en/docs',
    envKeys: ['ANTHROPIC_API_KEY'],
    models: [
      model('claude-sonnet-4-5', 'Claude Sonnet 4.5', 200_000),
      model('claude-haiku-4-5', 'Claude Haiku 4.5', 200_000),
    ],
    defaultModel: 'claude-sonnet-4-5',
    authMethods: ['api-key', 'oauth'],
    requiresAuth: true,
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    kind: 'openai-compatible',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    docsUrl: 'https://ai.google.dev/gemini-api/docs/openai',
    envKeys: ['GEMINI_API_KEY'],
    models: [
      model('gemini-2.5-flash', 'Gemini 2.5 Flash', 1_048_576),
      model('gemini-2.5-pro', 'Gemini 2.5 Pro', 1_048_576),
      model('gemini-2.0-flash', 'Gemini 2.0 Flash', 1_048_576),
    ],
    defaultModel: 'gemini-2.5-flash',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'xai',
    label: 'xAI (Grok)',
    kind: 'openai-compatible',
    baseUrl: 'https://api.x.ai/v1',
    docsUrl: 'https://docs.x.ai/docs/overview',
    envKeys: ['XAI_API_KEY'],
    models: [
      model('grok-4', 'Grok 4', 256_000),
      model('grok-3-mini', 'Grok 3 mini', 131_072),
      model('grok-2-vision-1212', 'Grok 2 Vision'),
    ],
    defaultModel: 'grok-4',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'mistral',
    label: 'Mistral AI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.mistral.ai/v1',
    docsUrl: 'https://docs.mistral.ai/getting-started/clients/',
    envKeys: ['MISTRAL_API_KEY'],
    models: [
      model('mistral-large-latest', 'Mistral Large', 128_000),
      model('mistral-medium-latest', 'Mistral Medium'),
      model('codestral-latest', 'Codestral'),
    ],
    defaultModel: 'mistral-large-latest',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    docsUrl: 'https://api-docs.deepseek.com/',
    envKeys: ['DEEPSEEK_API_KEY'],
    models: [
      model('deepseek-chat', 'DeepSeek Chat', 128_000),
      model('deepseek-reasoner', 'DeepSeek Reasoner', 128_000),
      model('deepseek-flash', 'DeepSeek Flash'),
    ],
    defaultModel: 'deepseek-chat',
    authMethods: ['api-key'],
    requiresAuth: true,
  },

  // ── Regional providers ────────────────────────────────────────────────────
  {
    id: 'qwen',
    label: 'Alibaba Qwen (DashScope)',
    kind: 'openai-compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    docsUrl: 'https://www.alibabacloud.com/help/en/model-studio/use-qwen-by-calling-api',
    envKeys: ['DASHSCOPE_API_KEY'],
    models: [
      model('qwen-plus', 'Qwen Plus'),
      model('qwen-max', 'Qwen Max'),
      model('qwen-coder-plus', 'Qwen Coder Plus'),
    ],
    defaultModel: 'qwen-plus',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'zhipu',
    label: 'Zhipu AI (BigModel)',
    kind: 'openai-compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    docsUrl: 'https://docs.bigmodel.cn/cn/guide/develop/openai/introduction',
    envKeys: ['ZHIPUAI_API_KEY'],
    models: [
      model('glm-4.6', 'GLM-4.6', 200_000),
      model('glm-4.5', 'GLM-4.5', 128_000),
      model('glm-4-plus', 'GLM-4 Plus', 128_000),
    ],
    defaultModel: 'glm-4.6',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'moonshot',
    label: 'Moonshot AI (Kimi)',
    kind: 'openai-compatible',
    baseUrl: 'https://api.moonshot.ai/v1',
    docsUrl: 'https://platform.moonshot.ai/docs/api/chat',
    envKeys: ['MOONSHOT_API_KEY'],
    models: [
      model('kimi-k2-0905-preview', 'Kimi K2'),
      model('moonshot-v1-32k', 'Moonshot v1 32K', 32_768),
      model('moonshot-v1-8k', 'Moonshot v1 8K', 8_192),
    ],
    defaultModel: 'kimi-k2-0905-preview',
    authMethods: ['api-key'],
    requiresAuth: true,
  },

  // ── Inference specialists ─────────────────────────────────────────────────
  {
    id: 'groq',
    label: 'Groq',
    kind: 'openai-compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    docsUrl: 'https://console.groq.com/docs',
    envKeys: ['GROQ_API_KEY'],
    models: [model('llama-3.3-70b-versatile', 'Llama 3.3 70B')],
    defaultModel: 'llama-3.3-70b-versatile',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'cerebras',
    label: 'Cerebras',
    kind: 'openai-compatible',
    baseUrl: 'https://api.cerebras.ai/v1',
    docsUrl: 'https://inference-docs.cerebras.ai/resources/openai',
    envKeys: ['CEREBRAS_API_KEY'],
    models: [
      model('llama-3.3-70b', 'Llama 3.3 70B'),
      model('llama3.1-8b', 'Llama 3.1 8B'),
      model('qwen-3-32b', 'Qwen 3 32B'),
    ],
    defaultModel: 'llama-3.3-70b',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'together',
    label: 'Together AI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.together.ai/v1',
    docsUrl: 'https://docs.together.ai/docs/openai-api-compatibility',
    envKeys: ['TOGETHER_API_KEY'],
    models: [
      model('meta-llama/Llama-3.3-70B-Instruct-Turbo', 'Llama 3.3 70B Turbo'),
      model('Qwen/Qwen2.5-Coder-32B-Instruct', 'Qwen 2.5 Coder 32B'),
      model('deepseek-ai/DeepSeek-V3', 'DeepSeek V3'),
    ],
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'fireworks',
    label: 'Fireworks AI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    docsUrl: 'https://docs.fireworks.ai/tools-sdks/openai-compatibility',
    envKeys: ['FIREWORKS_API_KEY'],
    models: [
      model('accounts/fireworks/models/llama-v3p3-70b-instruct', 'Llama 3.3 70B'),
      model('accounts/fireworks/models/qwen2p5-coder-32b-instruct', 'Qwen 2.5 Coder 32B'),
      model('accounts/fireworks/models/deepseek-v3', 'DeepSeek V3'),
    ],
    defaultModel: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'deepinfra',
    label: 'DeepInfra',
    kind: 'openai-compatible',
    baseUrl: 'https://api.deepinfra.com/v1/openai',
    docsUrl: 'https://deepinfra.com/docs/openai_api',
    envKeys: ['DEEPINFRA_API_KEY'],
    models: [
      model('meta-llama/Meta-Llama-3.1-70B-Instruct', 'Llama 3.1 70B'),
      model('deepseek-ai/DeepSeek-V3', 'DeepSeek V3'),
      model('Qwen/Qwen2.5-72B-Instruct', 'Qwen 2.5 72B'),
    ],
    defaultModel: 'meta-llama/Meta-Llama-3.1-70B-Instruct',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'siliconflow',
    label: 'SiliconFlow',
    kind: 'openai-compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    docsUrl: 'https://docs.siliconflow.cn/en/api-reference/chat-completions/chat-completions',
    envKeys: ['SILICONFLOW_API_KEY'],
    models: [
      model('Qwen/Qwen2.5-Coder-32B-Instruct', 'Qwen 2.5 Coder 32B'),
      model('deepseek-ai/DeepSeek-V3', 'DeepSeek V3'),
      model('meta-llama/Meta-Llama-3.1-70B-Instruct', 'Llama 3.1 70B'),
    ],
    defaultModel: 'Qwen/Qwen2.5-Coder-32B-Instruct',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'novita',
    label: 'Novita AI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.novita.ai/v3/openai',
    docsUrl: 'https://novita.ai/docs/',
    envKeys: ['NOVITA_API_KEY'],
    models: [
      model('deepseek/deepseek-v3-0324', 'DeepSeek V3'),
      model('meta-llama/llama-3.3-70b-instruct', 'Llama 3.3 70B'),
      model('qwen/qwen-2.5-72b-instruct', 'Qwen 2.5 72B'),
    ],
    defaultModel: 'deepseek/deepseek-v3-0324',
    authMethods: ['api-key'],
    requiresAuth: true,
  },
  {
    id: 'nebius',
    label: 'Nebius AI Studio',
    kind: 'openai-compatible',
    baseUrl: 'https://api.studio.nebius.com/v1',
    docsUrl: 'https://docs.nebius.com/',
    envKeys: ['NEBIUS_API_KEY'],
    models: [
      model('meta-llama/Meta-Llama-3.1-70B-Instruct', 'Llama 3.1 70B'),
      model('Qwen/Qwen2.5-72B-Instruct', 'Qwen 2.5 72B'),
      model('deepseek-ai/DeepSeek-V3', 'DeepSeek V3'),
    ],
    defaultModel: 'meta-llama/Meta-Llama-3.1-70B-Instruct',
    authMethods: ['api-key'],
    requiresAuth: true,
  },

  // ── Aggregators ───────────────────────────────────────────────────────────
  {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    docsUrl: 'https://openrouter.ai/docs',
    envKeys: ['OPENROUTER_API_KEY'],
    models: [
      model('openrouter/auto', 'Auto (best available)'),
      model('anthropic/claude-sonnet-4.5', 'Claude Sonnet 4.5'),
      model('openai/gpt-4o-mini', 'GPT-4o mini'),
    ],
    defaultModel: 'openrouter/auto',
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
    models: [
      model('openai/gpt-4o-mini', 'GPT-4o mini'),
      model('openai/gpt-4o', 'GPT-4o'),
      model('openai/gpt-5-mini', 'GPT-5 mini'),
    ],
    defaultModel: 'openai/gpt-4o-mini',
    authMethods: ['api-key'],
    requiresAuth: true,
  },

  // ── Local runtimes and custom endpoints ───────────────────────────────────
  {
    id: 'ollama',
    label: 'Ollama (local)',
    kind: 'openai-compatible',
    baseUrl: process.env.FORGE_OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434/v1',
    docsUrl: 'https://github.com/ollama/ollama/blob/main/docs/openai.md',
    envKeys: [],
    models: [model('qwen3-coder', 'Qwen3 Coder'), model('llama3.1', 'Llama 3.1')],
    defaultModel: 'qwen3-coder',
    authMethods: ['api-key'],
    requiresAuth: false,
  },
  {
    id: 'custom',
    label: 'Custom / self-hosted',
    kind: 'openai-compatible',
    baseUrl: process.env.FORGE_CUSTOM_BASE_URL?.trim() || 'http://127.0.0.1:8000/v1',
    docsUrl: 'https://platform.openai.com/docs/api-reference/chat',
    envKeys: ['FORGE_CUSTOM_API_KEY'],
    models: CUSTOM_MODELS,
    defaultModel: CUSTOM_MODELS[0]!.id,
    authMethods: ['api-key'],
    requiresAuth: false,
  },
];
