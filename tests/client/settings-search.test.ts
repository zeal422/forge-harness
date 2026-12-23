import { describe, expect, it } from 'vitest';
import { buildSettingsSearchIndex, searchSettingsEntries } from '@/lib/client/settings-search';
import type { ProjectRecord } from '@/lib/types';

const providers = [
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'anthropic', label: 'Anthropic' },
];
const projects: ProjectRecord[] = [
  {
    id: 'p1',
    name: 'Forge App',
    path: '/tmp/forge-app',
    pinned: false,
    archived: false,
    sessionCount: 2,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];
const index = buildSettingsSearchIndex(providers, projects);

describe('buildSettingsSearchIndex', () => {
  it('includes static key settings, provider entries, and project entries', () => {
    expect(index.some((item) => item.key === 'provider-api-key')).toBe(true);
    const deepseek = index.find((item) => item.key === 'provider-deepseek');
    expect(deepseek).toMatchObject({
      label: 'DeepSeek',
      section: 'providers',
      providerId: 'deepseek',
    });
    const project = index.find((item) => item.key === 'project-p1');
    expect(project).toMatchObject({
      label: 'Forge App',
      section: 'projects',
      projectId: 'p1',
      targetId: 'settings-project-p1',
    });
  });
});

describe('searchSettingsEntries', () => {
  it('finds providers by label and by id', () => {
    expect(searchSettingsEntries(index, 'DeepSeek')[0]?.providerId).toBe('deepseek');
    expect(searchSettingsEntries(index, 'anthropic')[0]?.providerId).toBe('anthropic');
  });

  it('finds projects by name and by path', () => {
    expect(searchSettingsEntries(index, 'forge app')[0]?.projectId).toBe('p1');
    expect(searchSettingsEntries(index, '/tmp/forge-app')[0]?.projectId).toBe('p1');
  });

  it('finds key settings by their terms', () => {
    expect(searchSettingsEntries(index, 'oauth').some((item) => item.section === 'providers')).toBe(
      true,
    );
    expect(searchSettingsEntries(index, 'default model')[0]?.targetId).toBe(
      'settings-default-model',
    );
    expect(searchSettingsEntries(index, 'permission mode')[0]?.targetId).toBe(
      'settings-default-permission-mode',
    );
    expect(searchSettingsEntries(index, 'database')[0]?.section).toBe('runtime');
    expect(searchSettingsEntries(index, 'unregister')[0]?.section).toBe('projects');
  });

  it('requires every token and returns nothing for empty queries', () => {
    expect(searchSettingsEntries(index, '')).toEqual([]);
    expect(searchSettingsEntries(index, '   ')).toEqual([]);
    expect(searchSettingsEntries(index, 'deepseek oauth')[0]?.providerId).toBe('deepseek');
    expect(searchSettingsEntries(index, 'deepseek zzz-no-match')).toEqual([]);
  });
});
