import type { Page, Route } from '@playwright/test';

export interface MockSettingsState {
  providerId: string;
  model: string;
  mode: string;
  savedCredential: boolean;
  patches: Array<Record<string, unknown>>;
  posts: Array<Record<string, unknown>>;
  projects: Array<Record<string, unknown>>;
  lastProjectId: string | null;
  sessionDeleted: boolean;
}

export const MOCK_PROVIDERS = [
  {
    id: 'openai',
    label: 'OpenAI',
    models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }],
    defaultModel: 'gpt-6.2-sol',
    authMethods: ['api-key'],
    requiresAuth: true,
    configured: true,
    oauthAvailable: false,
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    models: [
      { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
    ],
    defaultModel: 'claude-sonnet-5-6',
    authMethods: ['api-key'],
    requiresAuth: true,
    configured: true,
    oauthAvailable: false,
  },
  {
    id: 'zai',
    label: 'Z.AI',
    models: [
      { id: 'glm-5.4', label: 'GLM-5.4' },
      { id: 'glm-5.3', label: 'GLM-5.3' },
      { id: 'glm-5.3-flash', label: 'GLM-5.3 Flash' },
    ],
    defaultModel: 'glm-5.4',
    authMethods: ['api-key'],
    requiresAuth: true,
    configured: true,
    oauthAvailable: false,
  },
  {
    id: 'github-copilot',
    label: 'GitHub Copilot',
    models: [{ id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' }],
    defaultModel: 'gpt-5.3-codex',
    authMethods: ['oauth'],
    requiresAuth: true,
    configured: true,
    oauthAvailable: true,
  },
];

export const MOCK_STATS = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  toolCalls: 0,
  turns: 0,
  durationMs: 0,
  costUsd: 0,
};
export const MOCK_TIMESTAMPS = {
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

/**
 * Page-route mock of the settings/config/sessions/providers surface so UI
 * settings tests never mutate the shared e2e server's global defaults or
 * credentials, which parallel specs (visual baselines included) observe.
 * Real persistence and server-side default application stay covered by the
 * Vitest API tests; these mocks assert what the UI sends and displays.
 */
export async function mockSettingsServer(
  page: Page,
  options: {
    sourceTitle?: string;
    initialProjects?: Array<Record<string, unknown>>;
    lastProjectId?: string | null;
    includeSourceSession?: boolean;
    /** Return true after fulfilling the route to bypass the default mock. */
    handle?: (context: {
      route: Route;
      pathname: string;
      method: string;
      body: Record<string, unknown>;
    }) => boolean | Promise<boolean>;
  } = {},
): Promise<MockSettingsState> {
  const state: MockSettingsState = {
    providerId: 'openai',
    model: 'gpt-6.2-sol',
    mode: 'default',
    savedCredential: false,
    patches: [],
    posts: [],
    projects: [...(options.initialProjects ?? [])],
    lastProjectId: options.lastProjectId ?? null,
    sessionDeleted: false,
  };
  const sourceSummary = {
    id: 'source-1',
    title: options.sourceTitle ?? 'Source session',
    status: 'idle',
    model: 'gpt-6.2-sol',
    providerId: 'openai',
    permissionMode: 'auto',
    projectId: null,
    workspacePath: null,
    messageCount: 0,
    stats: MOCK_STATS,
    ...MOCK_TIMESTAMPS,
  };
  const sourceDetail = { ...sourceSummary, systemPrompt: null, todos: [], messages: [] };
  let lastCreated = sourceDetail;
  const fulfill = (
    route: { fulfill: (args: { status?: number; body: string }) => Promise<void> },
    body: unknown,
    status = 200,
  ) => route.fulfill({ status, body: JSON.stringify(body) });
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    const method = request.method();
    const body = (() => {
      try {
        return (request.postDataJSON() ?? {}) as Record<string, unknown>;
      } catch {
        return {};
      }
    })();
    if (options.handle && (await options.handle({ route, pathname, method, body }))) {
      return;
    }
    if (pathname === '/api/settings') {
      if (method === 'PATCH') {
        state.patches.push(body);
        if (typeof body.defaultProviderId === 'string') state.providerId = body.defaultProviderId;
        if (body.defaultProviderId === null) state.providerId = MOCK_PROVIDERS[0]!.id;
        if (typeof body.defaultModel === 'string') state.model = body.defaultModel;
        if (body.defaultModel === null) {
          state.model =
            MOCK_PROVIDERS.find((provider) => provider.id === state.providerId)?.defaultModel ??
            'gpt-6.2-sol';
        }
        if (typeof body.defaultPermissionMode === 'string') state.mode = body.defaultPermissionMode;
        if (body.defaultPermissionMode === null) state.mode = 'default';
        if (typeof body.lastProjectId === 'string') state.lastProjectId = body.lastProjectId;
        if (body.lastProjectId === null) state.lastProjectId = null;
      }
      await fulfill(route, {
        settings: {
          defaultProviderId: state.providerId,
          defaultModel: state.model,
          defaultPermissionMode: state.mode,
          lastProjectId: state.lastProjectId,
        },
      });
      return;
    }
    if (pathname === '/api/config') {
      const provider =
        MOCK_PROVIDERS.find((item) => item.id === state.providerId) ?? MOCK_PROVIDERS[0]!;
      await fulfill(route, {
        providers: MOCK_PROVIDERS,
        defaultProvider: provider.id,
        models: provider.models.map((model) => model.id),
        defaultModel: state.model,
        defaultPermissionMode: state.mode,
        permissionModes: ['auto', 'default', 'plan'],
        workspaceRoot: '/tmp/forge-settings-ws',
        llmConfigured: true,
        thinking: false,
        version: '0.0.0-test',
        deployTarget: 'local',
        projectsEnabled: true,
      });
      return;
    }
    if (pathname === '/api/projects') {
      if (method === 'POST') {
        const folder = typeof body.path === 'string' ? body.path : '';
        const project = {
          id: `mock-project-${state.projects.length + 1}`,
          name: typeof body.name === 'string' ? body.name : folder.split('/').pop(),
          path: folder,
          pinned: false,
          archived: false,
          sessionCount: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        };
        state.projects.push(project);
        await fulfill(route, { project }, 201);
        return;
      }
      await fulfill(route, { projects: state.projects });
      return;
    }
    if (pathname === '/api/providers') {
      const credential = state.savedCredential
        ? {
            providerId: 'deepseek',
            kind: 'api-key',
            source: 'stored',
            preview: 'sk-…fake',
            label: null,
            expiresAt: null,
            updatedAt: null,
          }
        : {
            providerId: 'deepseek',
            kind: 'api-key',
            source: 'none',
            preview: null,
            label: null,
            expiresAt: null,
            updatedAt: null,
          };
      await fulfill(route, {
        providers: [
          {
            id: 'deepseek',
            label: 'DeepSeek',
            kind: 'openai-compatible',
            docsUrl: 'https://api-docs.deepseek.com/',
            models: [{ id: 'deepseek-flash', label: 'DeepSeek Flash' }],
            defaultModel: 'deepseek-flash',
            authMethods: ['api-key'],
            requiresAuth: true,
            oauthAvailable: false,
            credential,
          },
          {
            id: 'anthropic',
            label: 'Anthropic',
            kind: 'anthropic',
            docsUrl: 'https://docs.anthropic.com',
            models: [
              { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
              { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
            ],
            defaultModel: 'claude-sonnet-5-6',
            authMethods: ['api-key'],
            requiresAuth: true,
            oauthAvailable: false,
            credential: {
              providerId: 'anthropic',
              kind: 'api-key',
              source: 'none',
              preview: null,
              label: null,
              expiresAt: null,
              updatedAt: null,
            },
          },
          {
            id: 'openai',
            label: 'OpenAI',
            kind: 'openai-compatible',
            docsUrl: 'https://platform.openai.com/docs',
            models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }],
            defaultModel: 'gpt-6.2-sol',
            authMethods: ['api-key'],
            requiresAuth: true,
            oauthAvailable: false,
            credential: {
              providerId: 'openai',
              kind: 'api-key',
              source: 'none',
              preview: null,
              label: null,
              expiresAt: null,
              updatedAt: null,
            },
          },
          {
            id: 'github-copilot',
            label: 'GitHub Copilot',
            kind: 'openai-compatible',
            docsUrl: 'https://docs.github.com/copilot',
            models: [{ id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' }],
            defaultModel: 'gpt-5.3-codex',
            authMethods: ['oauth'],
            requiresAuth: true,
            oauthAvailable: true,
            oauthNotes: 'Device sign-in with GitHub.',
            credential: {
              providerId: 'github-copilot',
              kind: 'oauth',
              source: 'none',
              preview: null,
              label: null,
              expiresAt: null,
              updatedAt: null,
            },
          },
        ],
      });
      return;
    }
    if (pathname === '/api/providers/deepseek/credentials') {
      state.savedCredential = method === 'POST';
      await fulfill(route, { ok: true });
      return;
    }
    if (pathname === '/api/sessions') {
      if (method === 'POST') {
        state.posts.push(body);
        lastCreated = {
          ...sourceDetail,
          id: 'created-1',
          title: typeof body.title === 'string' ? body.title : 'New session',
          providerId: typeof body.providerId === 'string' ? body.providerId : state.providerId,
          model: typeof body.model === 'string' ? body.model : state.model,
          permissionMode:
            typeof body.permissionMode === 'string' ? body.permissionMode : state.mode,
        };
        await fulfill(route, { session: lastCreated }, 201);
        return;
      }
      const sessions =
        state.sessionDeleted || options.includeSourceSession === false ? [] : [sourceSummary];
      await fulfill(route, { sessions });
      return;
    }
    if (pathname.startsWith('/api/sessions/')) {
      const id = pathname.slice('/api/sessions/'.length);
      if (method === 'DELETE') {
        state.sessionDeleted = true;
        await fulfill(route, { ok: true });
        return;
      }
      await fulfill(route, {
        session: id === 'source-1' ? sourceDetail : lastCreated,
        pending: { approvals: [], questions: [] },
      });
      return;
    }
    await route.fallback();
  });
  return state;
}
