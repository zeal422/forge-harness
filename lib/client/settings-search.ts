import type { ProjectRecord } from '../types';

export type SettingsSectionId = 'providers' | 'models' | 'general' | 'projects' | 'runtime';

/**
 * Search index for the Settings window: static key settings and rows per
 * section, plus one entry per provider and per project built from live
 * config and project data. Selecting a result navigates to its section and
 * scrolls its DOM target into view.
 */
export interface SettingsSearchEntry {
  key: string;
  label: string;
  hint: string;
  section: SettingsSectionId;
  keywords: string;
  providerId?: string;
  projectId?: string;
  targetId?: string;
  targetSelector?: string;
}

const entry = (item: SettingsSearchEntry): SettingsSearchEntry => ({ ...item });

export const STATIC_SETTINGS_SEARCH_ENTRIES: SettingsSearchEntry[] = [
  entry({
    key: 'provider-api-key',
    label: 'Provider API key',
    hint: 'Save or remove a BYOK key',
    section: 'providers',
    keywords: 'byok save key credential paste password stored',
    targetId: 'settings-provider-api-key',
  }),
  entry({
    key: 'provider-oauth',
    label: 'Connect with OAuth',
    hint: 'Sign in with OAuth',
    section: 'providers',
    keywords: 'oauth login connect sign in subscription',
    targetId: 'settings-provider-oauth',
  }),
  entry({
    key: 'provider-test',
    label: 'Test connection',
    hint: 'Live provider connection test',
    section: 'providers',
    keywords: 'test connection ping live check',
    targetId: 'settings-provider-test',
  }),
  entry({
    key: 'provider-models',
    label: 'Provider models',
    hint: 'Models offered by the selected provider',
    section: 'providers',
    keywords: 'models catalog suggestions list',
    targetId: 'settings-provider-models',
  }),
  entry({
    key: 'default-provider',
    label: 'Default provider',
    hint: 'Provider for new sessions',
    section: 'models',
    keywords: 'default provider new sessions app defaults llm',
    targetId: 'settings-default-provider',
  }),
  entry({
    key: 'default-model',
    label: 'Default model',
    hint: 'Model for new sessions',
    section: 'models',
    keywords: 'default model new sessions app defaults llm',
    targetId: 'settings-default-model',
  }),
  entry({
    key: 'default-permission-mode',
    label: 'Default permission mode',
    hint: 'Auto, default, or plan for new sessions',
    section: 'general',
    keywords: 'permission mode auto default plan approvals new sessions',
    targetId: 'settings-default-permission-mode',
  }),
  entry({
    key: 'current-defaults',
    label: 'Current new-session defaults',
    hint: 'Effective provider, model, and mode',
    section: 'general',
    keywords: 'current defaults summary effective provider model mode',
    targetId: 'settings-current-defaults',
  }),
  entry({
    key: 'add-project',
    label: 'Add a project',
    hint: 'Register a folder as a project',
    section: 'projects',
    keywords: 'add project folder register new path',
    targetId: 'settings-add-project',
  }),
  entry({
    key: 'folder-browser',
    label: 'Folder browser',
    hint: 'Browse server folders',
    section: 'projects',
    keywords: 'browse folders directory chooser picker navigate',
    targetId: 'settings-add-project',
  }),
  entry({
    key: 'change-project-folder',
    label: 'Change project folder',
    hint: 'Move a project to another folder',
    section: 'projects',
    keywords: 'change folder move repoint relocate',
    targetSelector: '[data-settings-project-card]',
  }),
  entry({
    key: 'unregister-project',
    label: 'Unregister project',
    hint: 'Remove the registry entry only',
    section: 'projects',
    keywords: 'unregister remove delete registry metadata files stay',
    targetSelector: '[data-settings-project-card]',
  }),
  entry({
    key: 'runtime-version',
    label: 'App version',
    hint: 'Forge version and runtime',
    section: 'runtime',
    keywords: 'version about runtime release',
    targetId: 'settings-runtime-app-version',
  }),
  entry({
    key: 'runtime-database',
    label: 'Database status',
    hint: 'SQLite schema and sweeper',
    section: 'runtime',
    keywords: 'database sqlite schema sweeper storage status',
    targetId: 'settings-runtime-database',
  }),
  entry({
    key: 'runtime-workspace-root',
    label: 'Workspace root',
    hint: 'Managed scratch workspaces root',
    section: 'runtime',
    keywords: 'workspace root scratch workspaces directory',
    targetId: 'settings-runtime-workspace-root',
  }),
  entry({
    key: 'runtime-access-gate',
    label: 'Access gate',
    hint: 'Token gate status',
    section: 'runtime',
    keywords: 'access gate token auth login loopback',
    targetId: 'settings-runtime-access-gate',
  }),
  entry({
    key: 'runtime-thinking',
    label: 'Thinking status',
    hint: 'Extended thinking on or off',
    section: 'runtime',
    keywords: 'thinking enabled disabled reasoning',
    targetId: 'settings-runtime-thinking',
  }),
];

export function buildSettingsSearchIndex(
  providers: ReadonlyArray<{ id: string; label: string }>,
  projects: ReadonlyArray<Pick<ProjectRecord, 'id' | 'name' | 'path'>>,
): SettingsSearchEntry[] {
  const providerEntries = providers.map((provider) =>
    entry({
      key: `provider-${provider.id}`,
      label: provider.label,
      hint: `${provider.id} · provider`,
      section: 'providers',
      keywords: `${provider.label} ${provider.id} provider api key oauth models`,
      providerId: provider.id,
      targetId: 'settings-provider-detail',
    }),
  );
  const projectEntries = projects.map((project) =>
    entry({
      key: `project-${project.id}`,
      label: project.name,
      hint: project.path,
      section: 'projects',
      keywords: `${project.name} ${project.path} project folder`,
      projectId: project.id,
      targetId: `settings-project-${project.id}`,
    }),
  );
  return [...STATIC_SETTINGS_SEARCH_ENTRIES, ...providerEntries, ...projectEntries];
}

export function searchSettingsEntries(
  entries: readonly SettingsSearchEntry[],
  query: string,
): SettingsSearchEntry[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const matches = entries.filter((item) => {
    const haystack = `${item.label} ${item.hint} ${item.keywords} ${item.section}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
  // Label matches outrank keyword-only matches, so "default model" lands on
  // the model row instead of the provider row that merely mentions models.
  const labelMatches = matches.filter((item) => {
    const label = item.label.toLowerCase();
    return tokens.every((token) => label.includes(token));
  });
  const rest = matches.filter((item) => !labelMatches.includes(item));
  return [...labelMatches, ...rest];
}
