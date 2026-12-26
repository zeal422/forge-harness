import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadWorkspaceSkills } from '@/lib/agent/skills';
import { skillTool } from '@/lib/tools/skills';
import { ALL_TOOLS, getTool, getToolsForRun } from '@/lib/tools/registry';
import { ToolInputError } from '@/lib/tools/types';
import { summarizeToolArgs } from '@/lib/tools/summarize';
import { makeToolContext } from '../helpers/tool-ctx';
import { procfsAvailable } from '../helpers/procfs';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-skill-tool-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeSkill(): string {
  const dir = path.join(workspace, '.forge', 'skills', 'code-review');
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    [
      '---',
      'name: Code Review',
      'description: Reviews diffs for correctness',
      '---',
      '',
      'Check every changed line against the checklist.',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'references', 'guide.md'), 'SUPPORTING_SECRET', 'utf8');
  return dir;
}

describe('skill tool', () => {
  it.skipIf(!procfsAvailable)(
    'returns the body, base directory, and supporting paths without supporting contents',
    async () => {
      const dir = writeSkill();
      const { ctx } = makeToolContext({ workspace });
      ctx.skills = loadWorkspaceSkills(workspace).skills;

      const result = await skillTool.execute({ name: 'code-review' }, ctx);
      expect(result.output).toContain('Check every changed line against the checklist.');
      expect(result.output).toContain(`Base directory: ${dir}`);
      expect(result.output).toContain('- references/guide.md');
      expect(result.output).not.toContain('SUPPORTING_SECRET');
      expect(result.data).toMatchObject({
        id: 'code-review',
        name: 'Code Review',
        baseDir: dir,
        files: ['references/guide.md'],
      });
    },
  );

  it.skipIf(!procfsAvailable)('rejects unknown skill names with the available ids', async () => {
    writeSkill();
    const { ctx } = makeToolContext({ workspace });
    ctx.skills = loadWorkspaceSkills(workspace).skills;
    await expect(skillTool.execute({ name: 'missing-skill' }, ctx)).rejects.toThrow(ToolInputError);
    await expect(skillTool.execute({ name: 'missing-skill' }, ctx)).rejects.toThrow(
      /Available skills: code-review/,
    );
  });

  it('rejects calls when no skills are loaded', async () => {
    const { ctx } = makeToolContext({ workspace });
    await expect(skillTool.execute({ name: 'anything' }, ctx)).rejects.toThrow(
      /No workspace skills are available/,
    );
  });

  it('rejects invalid input', async () => {
    const { ctx } = makeToolContext({ workspace });
    ctx.skills = [];
    await expect(skillTool.execute({}, ctx)).rejects.toThrow(ToolInputError);
    await expect(skillTool.execute({ name: '' }, ctx)).rejects.toThrow(ToolInputError);
    await expect(skillTool.execute({ name: 42 }, ctx)).rejects.toThrow(ToolInputError);
  });

  it('is a read-risk built-in available to subagents', () => {
    expect(skillTool.risk).toBe('read');
    expect(getTool('skill')).toBe(skillTool);
    expect(ALL_TOOLS).toHaveLength(13);
    const subagentTools = getToolsForRun({ subagent: true }).map((tool) => tool.name);
    expect(subagentTools).toContain('skill');
    expect(subagentTools).not.toContain('subagent');
  });

  it('summarizes skill calls by skill name', () => {
    expect(summarizeToolArgs('skill', { name: 'code-review' })).toBe('code-review');
    expect(summarizeToolArgs('skill', {})).toBe('');
  });
});
