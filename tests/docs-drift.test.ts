import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROVIDER_PRESETS } from '@/lib/providers/presets';
import { ALL_TOOLS } from '@/lib/tools/registry';

function read(file: string): string {
  return fs.readFileSync(path.join(process.cwd(), file), 'utf8');
}

const packageJson = JSON.parse(read('package.json')) as {
  version?: string;
  scripts: Record<string, string>;
};
const readme = read('README.md');
const agents = read('AGENTS.md');
const development = read('docs/development.md');
const providersDoc = read('docs/providers.md');
const toolsDoc = read('docs/tools.md');
const changelog = read('CHANGELOG.md');
const vitestConfig = read('vitest.config.mts');
const envExample = read('.env.example');

function thresholdsFromConfig(text: string): Map<string, number> {
  const thresholds = new Map<string, number>();
  for (const match of text.matchAll(
    /\b(lines|branches|functions|statements):\s*(\d+(?:\.\d+)?)/g,
  )) {
    thresholds.set(match[1]!, Number(match[2]));
  }
  return thresholds;
}

// The development table documents provider base URL overrides as one pattern
// row, so single-token FORGE_<ID>_BASE_URL keys are covered by that row.
// Keys with extra underscore segments still need an explicit documented row.
function isBaseUrlDocumented(key: string, doc: string): boolean {
  if (doc.includes(key)) return true;
  return doc.includes('FORGE_<ID>_BASE_URL') && /^FORGE_[A-Z]+_BASE_URL$/.test(key);
}

describe('docs drift', () => {
  it('keeps the package version and first changelog release aligned', () => {
    expect(packageJson.version).toMatch(/^\d+\.\d+\.\d+$/);
    const firstRelease = changelog.match(/^## \[(\d+\.\d+\.\d+)\] - \d{4}-\d{2}-\d{2}/m);
    expect(firstRelease?.[1]).toBe(packageJson.version);
  });

  it('keeps documented coverage thresholds aligned with the Vitest config', () => {
    const thresholds = thresholdsFromConfig(vitestConfig);
    expect([...thresholds.keys()].sort()).toEqual(['branches', 'functions', 'lines', 'statements']);
    for (const value of new Set(thresholds.values())) {
      expect(readme).toContain(`${value}%`);
      expect(development).toContain(`${value}%`);
    }
  });

  it('rejects a stale integer percentage for a decimal threshold', () => {
    const thresholds = thresholdsFromConfig('thresholds: { lines: 96.5, branches: 96.5 }');
    expect(thresholds.get('lines')).toBe(96.5);
    expect('coverage is 96% today').not.toContain(`${thresholds.get('lines')}%`);
    expect('coverage is 96.5% today').toContain(`${thresholds.get('lines')}%`);
  });

  it('only exempts base-url keys covered by the documented pattern row', () => {
    const doc = '| `FORGE_<ID>_BASE_URL` | - | Regional endpoint |';
    expect(isBaseUrlDocumented('FORGE_QWEN_BASE_URL', doc)).toBe(true);
    expect(isBaseUrlDocumented('FORGE_OLLAMA_BASE_URL', '| `FORGE_OLLAMA_BASE_URL` | x |')).toBe(
      true,
    );
    expect(isBaseUrlDocumented('FORGE_NEW_THING_BASE_URL', doc)).toBe(false);
    expect(isBaseUrlDocumented('MY_BASE_URL', doc)).toBe(false);
  });

  it('keeps provider and tool counts aligned with the catalogs', () => {
    expect(readme).toContain(`${PROVIDER_PRESETS.length} provider presets`);
    expect(providersDoc).toContain(`${PROVIDER_PRESETS.length} model providers`);
    expect(readme).toContain(`${ALL_TOOLS.length} tools`);
    expect(toolsDoc).toContain(`${ALL_TOOLS.length} built-in tools`);
  });

  it('keeps documented package commands present in package.json', () => {
    const commands = new Set<string>();
    for (const text of [readme, agents]) {
      for (const match of text.matchAll(/bun run ([a-z][a-z0-9:-]*)/g)) {
        commands.add(match[1]!);
      }
    }
    for (const command of commands) {
      expect(packageJson.scripts[command], command).toBeTypeOf('string');
    }
  });

  it('keeps documented environment variables present in the example file', () => {
    const exampleKeys = new Set<string>();
    for (const line of envExample.split('\n')) {
      const match = line
        .trim()
        .replace(/^#\s*/, '')
        .match(/^([A-Z][A-Z0-9_]*)=/);
      if (match) exampleKeys.add(match[1]!);
    }

    const documented = new Set<string>();
    for (const line of development.split('\n')) {
      if (!line.startsWith('|')) continue;
      const firstCell = line.split('|')[1] ?? '';
      for (const token of firstCell.replace(/`/g, ' ').split(/[\s/]+/)) {
        if (/^[A-Z][A-Z0-9_]*$/.test(token)) documented.add(token);
      }
    }
    for (const key of documented) {
      expect(exampleKeys.has(key), key).toBe(true);
    }
  });

  it('keeps app environment variables documented', () => {
    const exampleKeys = new Set<string>();
    for (const line of envExample.split('\n')) {
      const match = line
        .trim()
        .replace(/^#\s*/, '')
        .match(/^([A-Z][A-Z0-9_]*)=/);
      if (match) exampleKeys.add(match[1]!);
    }
    for (const key of exampleKeys) {
      if (!(key.startsWith('FORGE_') || key.startsWith('HARNESS_'))) continue;
      if (key.endsWith('_BASE_URL')) {
        expect(isBaseUrlDocumented(key, development), key).toBe(true);
        continue;
      }
      expect(development, key).toContain(key);
    }
  });
});
