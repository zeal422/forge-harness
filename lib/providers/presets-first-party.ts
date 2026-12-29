import type { ProviderPreset } from './types';
import { model } from './presets-shared';

/** First-party clouds plus subscription OAuth entries (ChatGPT, Copilot). */
export const FIRST_PARTY_PRESETS: ProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    docsUrl: 'https://platform.openai.com/docs',
    envKeys: ['OPENAI_API_KEY'],
    models: [
      model('gpt-6.3-astra', 'GPT-6.3 Astra', 1_050_000),
      model('gpt-6.2-sol', 'GPT-6.2 Sol', 1_050_000),
      model('gpt-6.1-terra', 'GPT-6.1 Terra', 1_050_000),
      model('gpt-6-luna', 'GPT-6 Luna', 1_050_000),
    ],
    defaultModel: 'gpt-6.2-sol',
    authMethods: ['api-key'],
    requiresAuth: true,
  },

  {
    id: 'chatgpt',
    label: 'ChatGPT subscription (Codex)',
    kind: 'responses',
    baseUrl: 'https://chatgpt.com/backend-api/codex',
    docsUrl: 'https://developers.openai.com/codex/auth',
    envKeys: [],
    models: [model('gpt-6.2-sol', 'GPT-6.2 Sol')],
    defaultModel: 'gpt-6.2-sol',
    authMethods: ['oauth'],
    requiresAuth: true,
    modelsUrl: null,
    oauth: {
      flow: 'redirect',
      authorizeUrl: 'https://auth.openai.com/oauth/authorize',
      tokenUrl: 'https://auth.openai.com/oauth/token',
      redirectUri: 'http://localhost:1455/auth/callback',
      scope: 'openid profile email offline_access',
      clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
      extraAuthorizeParams: {
        id_token_add_organizations: 'true',
        codex_cli_simplified_flow: 'true',
        originator: 'codex_cli_rs',
      },
      tokenRequestFormat: 'form',
      notes:
        'Sign in with your ChatGPT plan. The browser returns to a short-lived loopback listener on this machine, so connect from the same machine that runs Forge.',
    },
  },

  {
    id: 'anthropic',
    label: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    docsUrl: 'https://docs.anthropic.com/en/docs',
    envKeys: ['ANTHROPIC_API_KEY'],
    models: [
      model('claude-opus-5-6', 'Claude Opus 5.6', 1_000_000),
      model('claude-sonnet-5-6', 'Claude Sonnet 5.6', 1_000_000),
      model('claude-haiku-5-5', 'Claude Haiku 5.5', 1_000_000),
      model('claude-fable-5-2', 'Claude Fable 5.2', 1_000_000),
    ],
    defaultModel: 'claude-sonnet-5-6',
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
      model('gemini-4-carbon', 'Gemini 4 Carbon', 1_048_576),
      model('gemini-4-neon', 'Gemini 4 Neon', 1_048_576),
      model('gemini-helium', 'Gemini Helium', 1_048_576),
    ],
    defaultModel: 'gemini-4-carbon',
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
      model('grok-4.7', 'Grok 4.7', 500_000),
      model('grok-4.6', 'Grok 4.6', 500_000),
      model('grok-4.5', 'Grok 4.5', 500_000),
    ],
    defaultModel: 'grok-4.7',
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
      model('mistral-large-4-0', 'Mistral Large 4.0', 1_000_000),
      model('mistral-5-flash', 'Mistral 5 Flash', 1_000_000),
      model('mistral-5-nano', 'Mistral 5 Nano', 1_000_000),
    ],
    defaultModel: 'mistral-large-4-0',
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
      model('deepseek-flash', 'DeepSeek Flash', 1_000_000),
      model('deepseek-v4-pro', 'DeepSeek V4 Pro', 1_000_000),
    ],
    defaultModel: 'deepseek-flash',
    authMethods: ['api-key'],
    requiresAuth: true,
    echoReasoningContent: true,
  },

  {
    id: 'github-copilot',
    label: 'GitHub Copilot',
    kind: 'responses',
    baseUrl: 'https://api.githubcopilot.com',
    docsUrl: 'https://docs.github.com/copilot',
    envKeys: [],
    models: [model('gpt-5.3-codex', 'GPT-5.3 Codex')],
    defaultModel: 'gpt-5.3-codex',
    authMethods: ['oauth'],
    requiresAuth: true,
    headers: {
      'Copilot-Integration-Id': 'vscode-chat',
      'Editor-Version': 'vscode/1.95.0',
      'Editor-Plugin-Version': 'copilot-chat/0.22.0',
      'User-Agent': 'GitHubCopilotChat/0.22.0',
      'Openai-Intent': 'conversation-panel',
    },
    oauth: {
      flow: 'device',
      deviceCodeUrl: 'https://github.com/login/device/code',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      scope: 'read:user',
      clientId: 'Iv1.b507a08c87ecfe98',
      notes:
        'Unofficial: uses the public VS Code Copilot client id and internal token endpoint, which GitHub may change or block. github.com accounts only; Enterprise endpoints are not supported.',
    },
  },
];
