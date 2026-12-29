import type { ProviderPreset } from './types';
import { envModelList, model } from './presets-shared';

const LMSTUDIO_MODELS = envModelList(process.env.FORGE_LMSTUDIO_MODELS, 'qwen4');
const CUSTOM_MODELS = envModelList(process.env.FORGE_CUSTOM_MODELS, 'qwen4');
const LLAMACPP_MODELS = envModelList(process.env.FORGE_LLAMACPP_MODELS, 'qwen4');

/** Local runtimes and the custom endpoint. Env model lists read at module load. */
export const LOCAL_PRESETS: ProviderPreset[] = [
  {
    id: 'ollama',
    label: 'Ollama (local)',
    kind: 'openai-compatible',
    baseUrl: process.env.FORGE_OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434/v1',
    docsUrl: 'https://github.com/ollama/ollama/blob/main/docs/openai.md',
    envKeys: [],
    models: [
      model('qwen4', 'Qwen4'),
      model('mistral-5-flash', 'Mistral 5 Flash'),
      model('glm-5.3-flash', 'GLM-5.3 Flash'),
      model('deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'),
      model('kimi-k3.1-pro', 'Kimi K3.1 Pro'),
    ],
    defaultModel: 'qwen4',
    authMethods: ['api-key'],
    requiresAuth: false,
  },

  {
    id: 'lmstudio',
    label: 'LM Studio (local)',
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:1234/v1',
    docsUrl: 'https://lmstudio.ai/docs/app/api/endpoints/openai',
    envKeys: [],
    models: LMSTUDIO_MODELS,
    defaultModel: LMSTUDIO_MODELS[0]!.id,
    authMethods: ['api-key'],
    requiresAuth: false,
  },

  {
    id: 'llamacpp',
    label: 'llama.cpp server (local)',
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:8080/v1',
    docsUrl: 'https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md',
    envKeys: [],
    models: LLAMACPP_MODELS,
    defaultModel: LLAMACPP_MODELS[0]!.id,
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
