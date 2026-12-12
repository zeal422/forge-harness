import { describe, expect, it } from 'vitest';
import { getToolsForRun, mergeTools } from '@/lib/tools/registry';
import type { ToolDefinition } from '@/lib/tools/types';

function toolNamed(name: string): ToolDefinition {
  return {
    name,
    label: name,
    description: `${name} tool`,
    risk: 'read',
    parameters: { type: 'object', properties: {} },
    async execute() {
      return { output: '' };
    },
  };
}

describe('mergeTools', () => {
  it('keeps the first definition when a dynamic tool shadows a built-in name', () => {
    const builtin = toolNamed('bash');
    const shadowing = toolNamed('bash');
    const extra = toolNamed('web_search');
    const merged = mergeTools([builtin], [shadowing, extra]);
    expect(merged.map((entry) => entry.name)).toEqual(['bash', 'web_search']);
    expect(merged[0]).toBe(builtin);
  });
});

describe('getToolsForRun', () => {
  it('returns the full set for a main run and filters subagent-excluded tools otherwise', () => {
    const all = getToolsForRun();
    const subagent = getToolsForRun({ subagent: true });
    expect(subagent.length).toBeLessThan(all.length);
    for (const entry of subagent) {
      expect(all.some((tool) => tool.name === entry.name)).toBe(true);
    }
  });
});
