import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { POST as createProject, GET as listProjects } from '@/app/api/projects/route';
import {
  GET as getProject,
  PATCH as patchProject,
  DELETE as deleteProjectRoute,
} from '@/app/api/projects/[id]/route';
import { GET as browseProjects } from '@/app/api/projects/browse/route';
import { POST as purgeProjectRoute } from '@/app/api/projects/[id]/purge/route';
import { GET as getSettings, PATCH as patchSettings } from '@/app/api/settings/route';
import { GET as getConfig } from '@/app/api/config/route';
import { POST as createSession } from '@/app/api/sessions/route';
import { POST as importSession } from '@/app/api/sessions/import/route';
import { getStore, resetStoreForTests } from '@/lib/db';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { resolveWorkspaceForSession } from '@/lib/session-workspace';
import { listProviderPresets } from '@/lib/providers/registry';

let dir: string;
let folderA: string;
let folderB: string;
let savedEnv: Array<{ key: string; value: string | undefined; present: boolean }> = [];

function saveEnv(keys: string[]): void {
  savedEnv = keys.map((key) => ({ key, value: process.env[key], present: key in process.env }));
}

function restoreEnv(): void {
  for (const { key, value, present } of savedEnv) {
    if (present) process.env[key] = value;
    else delete process.env[key];
  }
  savedEnv = [];
}

function jsonRequest(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function patchSettingsBody(body: unknown): Promise<Response> {
  return patchSettings(jsonRequest('http://localhost/api/settings', 'PATCH', body));
}

beforeEach(() => {
  resetStoreForTests();
  saveEnv(['VERCEL', 'VERCEL_ENV', 'FORGE_DEFAULT_PROVIDER']);
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.FORGE_DEFAULT_PROVIDER;
  // Each test starts from unset stored defaults so ordering cannot leak.
  getStore().updateAppSettings({
    defaultProviderId: null,
    defaultModel: null,
    defaultPermissionMode: null,
    lastProjectId: null,
  });
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-api-projects-')));
  folderA = path.join(dir, 'alpha');
  folderB = path.join(dir, 'beta');
  fs.mkdirSync(folderA, { recursive: true });
  fs.mkdirSync(folderB, { recursive: true });
});

afterEach(() => {
  restoreEnv();
  resetStoreForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('project routes', () => {
  it('creates a project with the folder basename and dedupes by canonical path', async () => {
    const first = await (
      await createProject(jsonRequest('http://localhost/api/projects', 'POST', { path: folderA }))
    ).json();
    expect(first.project.name).toBe('alpha');
    expect(first.project.path).toBe(folderA);
    const link = path.join(dir, 'alpha-link');
    fs.symlinkSync(folderA, link, 'dir');
    const secondRes = await createProject(
      jsonRequest('http://localhost/api/projects', 'POST', { path: link }),
    );
    const second = await secondRes.json();
    expect(secondRes.status).toBe(200);
    expect(second.existing).toBe(true);
    expect(second.project.id).toBe(first.project.id);
    const extra = await createProject(
      jsonRequest('http://localhost/api/projects', 'POST', { path: folderB, evil: 'x' }),
    );
    expect(extra.status).toBe(400);
  });

  it('rejects relative, missing, and file paths', async () => {
    const file = path.join(folderA, 'f.txt');
    fs.writeFileSync(file, 'x');
    for (const bad of ['relative/path', path.join(dir, 'missing'), file]) {
      const res = await createProject(
        jsonRequest('http://localhost/api/projects', 'POST', { path: bad }),
      );
      expect(res.status).toBe(400);
    }
  });

  it('refuses project creation and browsing on Vercel', async () => {
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    const res = await createProject(
      jsonRequest('http://localhost/api/projects', 'POST', { path: folderA }),
    );
    expect(res.status).toBe(403);
    const browse = await browseProjects(
      new Request(`http://localhost/api/projects/browse?path=${encodeURIComponent(folderA)}`),
    );
    expect(browse.status).toBe(403);
    const list = await listProjects(new Request('http://localhost/api/projects'));
    expect(list.status).toBe(200);
  });

  it('renames, pins, archives, and changes folders with session snapshots following', async () => {
    const project = getStore().createProject({ name: 'Alpha', path: folderA });
    const session = getStore().createSession({ projectId: project.id, workspacePath: folderA });
    const moved = path.join(dir, 'alpha-moved');
    fs.mkdirSync(moved);
    const ctx = { params: Promise.resolve({ id: project.id }) };
    expect((await getProject(new Request('http://x'), ctx)).status).toBe(200);
    const renamed = await (
      await patchProject(jsonRequest('http://x', 'PATCH', { name: 'Renamed', pinned: true }), ctx)
    ).json();
    expect(renamed.project).toMatchObject({ name: 'Renamed', pinned: true });
    const movedRes = await (
      await patchProject(jsonRequest('http://x', 'PATCH', { path: moved }), ctx)
    ).json();
    expect(movedRes.project.path).toBe(moved);
    expect(getStore().getSession(session.id)!.workspacePath).toBe(moved);
    const other = getStore().createProject({ name: 'Beta', path: folderB });
    const clash = await patchProject(jsonRequest('http://x', 'PATCH', { path: moved }), {
      params: Promise.resolve({ id: other.id }),
    });
    expect(clash.status).toBe(409);
    const empty = await patchProject(jsonRequest('http://x', 'PATCH', {}), ctx);
    expect(empty.status).toBe(400);
    const missing = await patchProject(jsonRequest('http://x', 'PATCH', { name: 'Nope' }), {
      params: Promise.resolve({ id: 'missing' }),
    });
    expect(missing.status).toBe(404);
  });

  it('unregistering removes only metadata and detaches sessions', async () => {
    const project = getStore().createProject({ name: 'Alpha', path: folderA });
    const marker = path.join(folderA, 'keep.txt');
    fs.writeFileSync(marker, 'precious');
    const session = getStore().createSession({ projectId: project.id, workspacePath: folderA });
    const ctx = { params: Promise.resolve({ id: project.id }) };
    const res = await deleteProjectRoute(new Request('http://x', { method: 'DELETE' }), ctx);
    expect(res.status).toBe(200);
    expect(getStore().getProject(project.id)).toBeNull();
    const detached = getStore().getSession(session.id)!;
    expect(detached.projectId).toBeNull();
    expect(detached.workspacePath).toBe(folderA);
    expect(fs.readFileSync(marker, 'utf8')).toBe('precious');
    const again = await deleteProjectRoute(new Request('http://x', { method: 'DELETE' }), ctx);
    expect(again.status).toBe(404);
  });

  it('classifies only unique-path project update failures as conflicts', async () => {
    const project = getStore().createProject({ name: 'Alpha', path: folderA });
    const ctx = { params: Promise.resolve({ id: project.id }) };
    const unique = vi.spyOn(getStore(), 'updateProject').mockImplementationOnce(() => {
      throw new Error('UNIQUE constraint failed: projects.path');
    });
    const conflict = await patchProject(jsonRequest('http://x', 'PATCH', { name: 'Beta' }), ctx);
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toContain('Another project already uses that folder');
    unique.mockRestore();
    vi.spyOn(getStore(), 'updateProject').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await expect(
      patchProject(jsonRequest('http://x', 'PATCH', { name: 'Beta' }), ctx),
    ).rejects.toThrow('disk full');
    vi.restoreAllMocks();
  });

  it('refuses a project folder change while a run is active in the old folder', async () => {
    const project = getStore().createProject({ name: 'Alpha', path: folderA });
    const session = getStore().createSession({
      permissionMode: 'auto',
      projectId: project.id,
      workspacePath: folderA,
    });
    const registry = getRunRegistry();
    registry.start(session.id, 'active-run', folderA);
    const ctx = { params: Promise.resolve({ id: project.id }) };
    try {
      const blocked = await patchProject(jsonRequest('http://x', 'PATCH', { path: folderB }), ctx);
      expect(blocked.status).toBe(409);
      expect(await blocked.text()).toContain('Stop active runs in this folder');
      const unchanged = getStore().getProject(project.id)!;
      expect(unchanged.path).toBe(folderA);
      expect(getStore().getSession(session.id)!.workspacePath).toBe(folderA);
      expect(resolveWorkspaceForSession(getStore(), getStore().getSession(session.id)!)).toBe(
        folderA,
      );
      // Non-path updates still work during the run.
      const renamed = await patchProject(
        jsonRequest('http://x', 'PATCH', { name: 'Renamed', path: folderA }),
        ctx,
      );
      expect(renamed.status).toBe(200);
      expect((await renamed.json()).project.name).toBe('Renamed');
    } finally {
      registry.finish(session.id, 'completed');
    }
    const moved = await patchProject(jsonRequest('http://x', 'PATCH', { path: folderB }), ctx);
    expect(moved.status).toBe(200);
    expect(getStore().getProject(project.id)!.path).toBe(folderB);
    expect(getStore().getSession(session.id)!.workspacePath).toBe(folderB);
    expect(resolveWorkspaceForSession(getStore(), getStore().getSession(session.id)!)).toBe(
      folderB,
    );
  });

  it('preserves trailing whitespace in a project folder path', async () => {
    const spaceDir = path.join(dir, 'trail ');
    fs.mkdirSync(spaceDir);
    const res = await createProject(
      jsonRequest('http://localhost/api/projects', 'POST', { path: spaceDir }),
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.project.path).toBe(spaceDir);
    expect(body.project.name).toBe('trail ');
  });

  it('refuses session creation when a project folder was redirected by a symlink', async () => {
    const project = await (
      await createProject(jsonRequest('http://localhost/api/projects', 'POST', { path: folderA }))
    ).json();
    fs.rmSync(folderA, { recursive: true, force: true });
    fs.symlinkSync(folderB, folderA, 'dir');
    const res = await createSession(
      jsonRequest('http://localhost/api/sessions', 'POST', { projectId: project.project.id }),
    );
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toMatch(/Re-select the folder/);
    expect(
      getStore()
        .listSessions()
        .some((item) => item.projectId === project.project.id),
    ).toBe(false);
  });

  it('purge deletes the project and its sessions but never folder files', async () => {
    const project = getStore().createProject({ name: 'Alpha', path: folderA });
    const other = getStore().createProject({ name: 'Beta', path: folderB });
    const marker = path.join(folderA, 'keep.txt');
    fs.writeFileSync(marker, 'precious');
    const doomed = getStore().createSession({
      projectId: project.id,
      workspacePath: folderA,
    });
    const spared = getStore().createSession({ projectId: other.id, workspacePath: folderB });
    const ctx = { params: Promise.resolve({ id: project.id }) };

    const res = await purgeProjectRoute(jsonRequest('http://localhost', 'POST', {}), ctx);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, deletedSessionIds: [doomed.id] });
    expect(getStore().getProject(project.id)).toBeNull();
    expect(getStore().getSession(doomed.id)).toBeNull();
    expect(getStore().getSession(spared.id)?.projectId).toBe(other.id);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it('purge returns 404 for a missing project', async () => {
    const ctx = { params: Promise.resolve({ id: 'missing' }) };
    const res = await purgeProjectRoute(jsonRequest('http://localhost', 'POST', {}), ctx);
    expect(res.status).toBe(404);
  });

  it('purge refuses while a run is active in the project folder', async () => {
    const project = getStore().createProject({ name: 'Alpha', path: folderA });
    const session = getStore().createSession({
      projectId: project.id,
      workspacePath: folderA,
    });
    const ctx = { params: Promise.resolve({ id: project.id }) };
    const registry = getRunRegistry();
    registry.start(session.id, 'active-run', folderA);
    try {
      const res = await purgeProjectRoute(jsonRequest('http://localhost', 'POST', {}), ctx);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('project-workspace-busy');
      expect(getStore().getProject(project.id)?.id).toBe(project.id);
      expect(getStore().getSession(session.id)).not.toBeNull();
    } finally {
      registry.finish(session.id, 'completed');
    }
  });

  it('purge refuses on a claimed run_owner even without a registered run', async () => {
    const project = getStore().createProject({ name: 'Alpha', path: folderA });
    const session = getStore().createSession({
      projectId: project.id,
      workspacePath: folderA,
    });
    expect(getStore().claimSessionRun(session.id, {}, 'owner-1')).toBe(true);
    const ctx = { params: Promise.resolve({ id: project.id }) };

    const res = await purgeProjectRoute(jsonRequest('http://localhost', 'POST', {}), ctx);

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('project-workspace-busy');
    expect(getStore().getProject(project.id)?.id).toBe(project.id);
    expect(getStore().getSession(session.id)?.status).toBe('running');
  });

  it('browses directories only and rejects hostile paths', async () => {
    fs.mkdirSync(path.join(folderA, 'sub'));
    fs.writeFileSync(path.join(folderA, 'file.txt'), 'x');
    const res = await browseProjects(
      new Request(`http://localhost/api/projects/browse?path=${encodeURIComponent(folderA)}`),
    );
    const body = await res.json();
    expect(body.path).toBe(folderA);
    expect(body.entries.map((entry: { name: string }) => entry.name)).toEqual(['sub']);
    for (const bad of ['relative', path.join(dir, 'missing'), path.join(folderA, 'file.txt')]) {
      const badRes = await browseProjects(
        new Request(`http://localhost/api/projects/browse?path=${encodeURIComponent(bad)}`),
      );
      expect(badRes.status).toBe(400);
    }
  });
});

describe('settings routes', () => {
  it('falls back to FORGE_DEFAULT_PROVIDER when nothing is stored', async () => {
    process.env.FORGE_DEFAULT_PROVIDER = 'anthropic';
    const res = await getSettings();
    const body = await res.json();
    const preset = listProviderPresets().find((item) => item.id === 'anthropic')!;
    expect(body.settings.defaultProviderId).toBe('anthropic');
    expect(body.settings.defaultModel).toBe(preset.defaultModel);
    expect(body.settings.defaultPermissionMode).toBe('default');
  });

  it('falls back to the first configured provider when nothing is stored', async () => {
    const envKeys = listProviderPresets().flatMap((preset) => preset.envKeys);
    const savedKeys = envKeys.map((key) => [key, process.env[key]] as const);
    for (const key of envKeys) delete process.env[key];
    try {
      // Anthropic has a stored credential, OpenAI only an env key. Preset
      // order decides, so OpenAI (first) wins over the stored Anthropic.
      getStore().setProviderCredential('anthropic', {
        kind: 'api-key',
        apiKey: 'sk-stored-anthropic-1',
      });
      process.env.OPENAI_API_KEY = 'sk-env-openai-123456';
      const body = await (await getSettings()).json();
      expect(body.settings.defaultProviderId).toBe('openai');
      expect(body.settings.defaultModel).toBe('gpt-6.2-sol');
      const config = await (await getConfig()).json();
      expect(config.defaultProvider).toBe('openai');
      expect(config.defaultModel).toBe('gpt-6.2-sol');
    } finally {
      // The per-file test database survives resetStoreForTests, so remove
      // the stored credential before a later test reads configured defaults.
      getStore().deleteProviderCredential('anthropic');
      for (const [key, value] of savedKeys) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('persists a valid provider and model pair and reflects it in config', async () => {
    const preset = listProviderPresets().find((item) => item.id === 'anthropic')!;
    const res = await patchSettingsBody({
      defaultProviderId: 'anthropic',
      defaultModel: preset.models[0]!.id,
      defaultPermissionMode: 'plan',
    });
    expect(res.status).toBe(200);
    const config = await (await getConfig()).json();
    expect(config.defaultProvider).toBe('anthropic');
    expect(config.defaultModel).toBe(preset.models[0]!.id);
    expect(config.defaultPermissionMode).toBe('plan');
    expect(config.projectsEnabled).toBe(true);
    expect(config.deployTarget).toBe('local');
  });

  it('rejects unknown providers, foreign models, unknown keys, and unknown projects', async () => {
    expect((await patchSettingsBody({ defaultProviderId: 'nope', defaultModel: 'x' })).status).toBe(
      400,
    );
    expect(
      (await patchSettingsBody({ defaultProviderId: 'anthropic', defaultModel: 'glm-5.3-flash' }))
        .status,
    ).toBe(400);
    expect((await patchSettingsBody({ secret: 'x' })).status).toBe(400);
    expect((await patchSettingsBody({ lastProjectId: 'missing' })).status).toBe(400);
    expect((await patchSettingsBody({})).status).toBe(400);
  });

  it('clears the stored model when the provider switches without a model', async () => {
    await patchSettingsBody({ defaultProviderId: 'openai', defaultModel: 'gpt-6.2-sol' });
    const res = await patchSettingsBody({ defaultProviderId: 'anthropic' });
    const body = await res.json();
    const preset = listProviderPresets().find((item) => item.id === 'anthropic')!;
    expect(body.settings.defaultModel).toBe(preset.defaultModel);
  });

  it('applies a model-only save made under the environment provider fallback', async () => {
    process.env.FORGE_DEFAULT_PROVIDER = 'anthropic';
    const res = await patchSettingsBody({ defaultModel: 'claude-haiku-5-5' });
    expect(res.status).toBe(200);
    const settings = await (await getSettings()).json();
    expect(settings.settings.defaultProviderId).toBe('anthropic');
    expect(settings.settings.defaultModel).toBe('claude-haiku-5-5');
    const config = await (await getConfig()).json();
    expect(config.defaultProvider).toBe('anthropic');
    expect(config.defaultModel).toBe('claude-haiku-5-5');
    const created = await (
      await createSession(jsonRequest('http://localhost/api/sessions', 'POST', {}))
    ).json();
    expect(created.session.providerId).toBe('anthropic');
    expect(created.session.model).toBe('claude-haiku-5-5');
  });

  it('reports hosted mode coercion in settings and config while preserving local modes', async () => {
    getStore().updateAppSettings({ defaultPermissionMode: 'plan' });
    const localSettings = await (await getSettings()).json();
    const localConfig = await (await getConfig()).json();
    expect(localSettings.settings.defaultPermissionMode).toBe('plan');
    expect(localConfig.defaultPermissionMode).toBe('plan');

    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    const hostedSettings = await (await getSettings()).json();
    const hostedConfig = await (await getConfig()).json();
    expect(hostedSettings.settings.defaultPermissionMode).toBe('auto');
    expect(hostedConfig.defaultPermissionMode).toBe('auto');
    const created = await (
      await createSession(jsonRequest('http://localhost/api/sessions', 'POST', {}))
    ).json();
    expect(created.session.permissionMode).toBe('auto');
  });

  it('allows mode and project updates when stored defaults are obsolete', async () => {
    getStore().updateAppSettings({
      defaultProviderId: 'removed-provider',
      defaultModel: 'whatever',
    });
    const modeOnly = await patchSettingsBody({ defaultPermissionMode: 'plan' });
    expect(modeOnly.status).toBe(200);
    expect((await modeOnly.json()).settings.defaultPermissionMode).toBe('plan');
    const project = getStore().createProject({ name: 'Alpha', path: folderA });
    const projectOnly = await patchSettingsBody({ lastProjectId: project.id });
    expect(projectOnly.status).toBe(200);
    expect((await projectOnly.json()).settings.lastProjectId).toBe(project.id);

    getStore().updateAppSettings({
      defaultProviderId: 'anthropic',
      defaultModel: 'gpt-6.2-sol',
    });
    const obsoleteModel = await patchSettingsBody({ defaultPermissionMode: 'auto' });
    expect(obsoleteModel.status).toBe(200);
    expect((await obsoleteModel.json()).settings.defaultPermissionMode).toBe('auto');
    // Explicit invalid values are still rejected.
    expect((await patchSettingsBody({ defaultProviderId: 'nope' })).status).toBe(400);
    expect((await patchSettingsBody({ defaultModel: 'no-such-model' })).status).toBe(400);
  });

  it('validates a model against the environment provider when clearing the stored provider', async () => {
    process.env.FORGE_DEFAULT_PROVIDER = 'anthropic';
    getStore().updateAppSettings({
      defaultProviderId: 'openai',
      defaultModel: 'gpt-6.2-sol',
    });
    const res = await patchSettingsBody({
      defaultProviderId: null,
      defaultModel: 'claude-haiku-5-5',
    });
    expect(res.status).toBe(200);
    const settings = await (await getSettings()).json();
    expect(settings.settings.defaultProviderId).toBe('anthropic');
    expect(settings.settings.defaultModel).toBe('claude-haiku-5-5');
    const config = await (await getConfig()).json();
    expect(config.defaultProvider).toBe('anthropic');
    expect(config.defaultModel).toBe('claude-haiku-5-5');

    getStore().updateAppSettings({
      defaultProviderId: 'openai',
      defaultModel: 'gpt-6.2-sol',
    });
    const foreign = await patchSettingsBody({
      defaultProviderId: 'openai',
      defaultModel: 'claude-haiku-5-5',
    });
    expect(foreign.status).toBe(400);
  });

  it('validates a model-only update against the effective fallback when the stored provider is obsolete', async () => {
    process.env.FORGE_DEFAULT_PROVIDER = 'anthropic';
    getStore().updateAppSettings({
      defaultProviderId: 'removed-provider',
      defaultModel: 'obsolete-model',
    });
    const res = await patchSettingsBody({ defaultModel: 'claude-haiku-5-5' });
    expect(res.status).toBe(200);
    const settings = await (await getSettings()).json();
    expect(settings.settings.defaultProviderId).toBe('anthropic');
    expect(settings.settings.defaultModel).toBe('claude-haiku-5-5');
    expect((await patchSettingsBody({ defaultModel: 'gpt-6.2-sol' })).status).toBe(400);
    expect((await patchSettingsBody({ defaultProviderId: 'nope' })).status).toBe(400);

    // Without the environment fallback (and with no provider configured)
    // the first catalog preset applies.
    delete process.env.FORGE_DEFAULT_PROVIDER;
    const envKeys = listProviderPresets().flatMap((preset) => preset.envKeys);
    const savedKeys = envKeys.map((key) => [key, process.env[key]] as const);
    for (const key of envKeys) delete process.env[key];
    try {
      const catalog = await patchSettingsBody({ defaultModel: 'gpt-6.2-sol' });
      expect(catalog.status).toBe(200);
      const catalogSettings = await (await getSettings()).json();
      expect(catalogSettings.settings.defaultProviderId).toBe('openai');
      expect(catalogSettings.settings.defaultModel).toBe('gpt-6.2-sol');
    } finally {
      for (const [key, value] of savedKeys) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('clears the stored model when the provider is cleared to the environment fallback', async () => {
    process.env.FORGE_DEFAULT_PROVIDER = 'anthropic';
    getStore().updateAppSettings({
      defaultProviderId: 'openai',
      defaultModel: 'gpt-6.2-sol',
    });
    const res = await patchSettingsBody({ defaultProviderId: null });
    expect(res.status).toBe(200);
    const settings = await (await res.json()).settings;
    expect(settings.defaultProviderId).toBe('anthropic');
    expect(settings.defaultModel).toBe('claude-sonnet-5-6');
  });

  it('accepts a no-op provider repeat with an unchanged obsolete stored model', async () => {
    getStore().updateAppSettings({
      defaultProviderId: 'anthropic',
      defaultModel: 'obsolete-model',
    });
    const res = await patchSettingsBody({ defaultProviderId: 'anthropic' });
    expect(res.status).toBe(200);
    const settings = await (await getSettings()).json();
    expect(settings.settings.defaultProviderId).toBe('anthropic');
    expect(settings.settings.defaultModel).toBe('claude-sonnet-5-6');
    const config = await (await getConfig()).json();
    expect(config.defaultProvider).toBe('anthropic');
    expect(config.defaultModel).toBe('claude-sonnet-5-6');
    expect(
      (await patchSettingsBody({ defaultProviderId: 'anthropic', defaultModel: 'no-such-model' }))
        .status,
    ).toBe(400);
  });

  it('coerces the default permission mode to auto on Vercel', async () => {
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    const res = await patchSettingsBody({ defaultPermissionMode: 'plan' });
    const body = await res.json();
    expect(body.settings.defaultPermissionMode).toBe('auto');
  });
});

describe('session creation with settings and projects', () => {
  it('applies stored defaults when fields are omitted, explicit fields win', async () => {
    await patchSettingsBody({
      defaultProviderId: 'anthropic',
      defaultModel: 'claude-sonnet-5-6',
      defaultPermissionMode: 'plan',
    });
    const created = await (
      await createSession(jsonRequest('http://localhost/api/sessions', 'POST', {}))
    ).json();
    expect(created.session.providerId).toBe('anthropic');
    expect(created.session.model).toBe('claude-sonnet-5-6');
    expect(created.session.permissionMode).toBe('plan');
    const explicit = await (
      await createSession(
        jsonRequest('http://localhost/api/sessions', 'POST', {
          providerId: 'openai',
          model: 'gpt-6.2-sol',
          permissionMode: 'auto',
        }),
      )
    ).json();
    expect(explicit.session).toMatchObject({
      providerId: 'openai',
      model: 'gpt-6.2-sol',
      permissionMode: 'auto',
    });
  });

  it('binds a session to a validated project and rejects bad project ids', async () => {
    const project = getStore().createProject({ name: 'Alpha', path: folderA });
    const created = await createSession(
      jsonRequest('http://localhost/api/sessions', 'POST', { projectId: project.id }),
    );
    const body = await created.json();
    expect(created.status).toBe(201);
    expect(body.session.projectId).toBe(project.id);
    expect(body.session.workspacePath).toBe(folderA);
    const unknown = await createSession(
      jsonRequest('http://localhost/api/sessions', 'POST', { projectId: 'missing' }),
    );
    expect(unknown.status).toBe(400);
    getStore().updateProject(project.id, { archived: true });
    const archived = await createSession(
      jsonRequest('http://localhost/api/sessions', 'POST', { projectId: project.id }),
    );
    expect(archived.status).toBe(400);
  });

  it('imports sessions as scratch, ignoring imported project fields', async () => {
    const res = await importSession(
      jsonRequest('http://localhost/api/sessions/import', 'POST', {
        format: 'forge-session',
        version: 1,
        session: {
          title: 'Imported',
          projectId: 'evil-project',
          workspacePath: '/etc',
        },
        messages: [],
      }),
    );
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.session.projectId).toBeNull();
    expect(body.session.workspacePath).toBeNull();
  });
});
