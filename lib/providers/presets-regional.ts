import type { ProviderPreset } from './types';
import { model } from './presets-shared';

/** Regional providers. Order matters: configured-provider resolution scans in preset order. */
export const REGIONAL_PRESETS: ProviderPreset[] = [
  {
    id: 'qwen',
    label: 'Alibaba Qwen (DashScope)',
    kind: 'openai-compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    docsUrl: 'https://www.alibabacloud.com/help/en/model-studio/use-qwen-by-calling-api',
    envKeys: ['DASHSCOPE_API_KEY'],
    models: [
      model('qwen4-max', 'Qwen4 Max', 1_000_000),
      model('qwen3.8-max', 'Qwen3.8 Max', 1_000_000),
      model('qwen3.8-flash', 'Qwen3.8 Flash', 1_000_000),
      model('qwen4-35b-a3b', 'Qwen4 35B A3B', 1_000_000),
    ],
    defaultModel: 'qwen4-max',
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
      model('glm-5.4', 'GLM-5.4', 1_000_000),
      model('glm-5.3', 'GLM-5.3', 1_000_000),
      model('glm-5.3-flash', 'GLM-5.3 Flash', 1_000_000),
    ],
    defaultModel: 'glm-5.4',
    authMethods: ['api-key'],
    requiresAuth: true,
    echoReasoningContent: true,
  },

  {
    id: 'zai',
    label: 'Z.AI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    docsUrl: 'https://docs.z.ai/',
    envKeys: ['ZAI_API_KEY'],
    models: [
      model('glm-5.4', 'GLM-5.4', 1_000_000),
      model('glm-5.3', 'GLM-5.3', 1_000_000),
      model('glm-5.3-flash', 'GLM-5.3 Flash', 1_000_000),
    ],
    defaultModel: 'glm-5.4',
    authMethods: ['api-key'],
    requiresAuth: true,
    echoReasoningContent: true,
  },

  {
    id: 'moonshot',
    label: 'Moonshot AI (Kimi)',
    kind: 'openai-compatible',
    baseUrl: 'https://api.moonshot.ai/v1',
    docsUrl: 'https://platform.moonshot.ai/docs/api/chat',
    envKeys: ['MOONSHOT_API_KEY'],
    models: [
      model('kimi-k3.1-pro', 'Kimi K3.1 Pro', 1_048_576),
      model('kimi-k3.1-pro-highspeed', 'Kimi K3.1 Pro Highspeed', 1_048_576),
      model('kimi-k3', 'Kimi K3', 1_048_576),
    ],
    defaultModel: 'kimi-k3.1-pro',
    authMethods: ['api-key'],
    requiresAuth: true,
    echoReasoningContent: true,
  },
];
