import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSystemPrompt } from '@/lib/agent/prompts';
import { systemContent, type PromptContext } from '@/lib/agent/run-setup';
import { loadWorkspaceSkills } from '@/lib/agent/skills';
import type { RunDeps } from '@/lib/agent/run-types';
import { procfsAvailable } from '../helpers/procfs';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-skills-prompt-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeSkill(): void {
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
      'SECRET_BODY_MARKER check every changed line.',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'references', 'guide.md'), 'SUPPORTING_MARKER', 'utf8');
}

const baseInput = {
  workspace: '/tmp/skills-prompt-workspace',
  mode: 'auto' as const,
  todos: [],
  model: 'test-model',
  toolIndex: '- skill: Load a workspace skill',
  git: { isRepo: false, branch: null, status: [], recentCommits: [] },
};

describe('skills in the system prompt', () => {
  it.skipIf(!procfsAvailable)(
    'lists id, label, and description without the body or supporting content',
    () => {
      writeSkill();
      const { skills } = loadWorkspaceSkills(workspace);
      const prompt = buildSystemPrompt({
        ...baseInput,
        skills: skills.map((skill) => ({
          id: skill.id,
          name: skill.name,
          description: skill.description,
        })),
      });
      expect(prompt).toContain('# Skills');
      expect(prompt).toContain('- code-review (Code Review): Reviews diffs for correctness');
      expect(prompt).toContain('call the skill tool with its id');
      expect(prompt).not.toContain('SECRET_BODY_MARKER');
      expect(prompt).not.toContain('SUPPORTING_MARKER');
    },
  );

  it.skipIf(!procfsAvailable)('shows only the capped label in the system prompt', () => {
    const dir = path.join(workspace, '.forge', 'skills', 'huge-label');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${'N'.repeat(30_000)}\ndescription: Huge label skill\n---\n\nBody.\n`,
      'utf8',
    );
    const { skills } = loadWorkspaceSkills(workspace);
    const prompt = buildSystemPrompt({
      ...baseInput,
      skills: skills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
      })),
    });
    expect(prompt).toContain(`${'N'.repeat(100)}`);
    expect(prompt).not.toContain('N'.repeat(200));
  });

  it('omits the label when it falls back to the id', () => {
    const prompt = buildSystemPrompt({
      ...baseInput,
      skills: [{ id: 'plain-skill', name: 'plain-skill', description: 'Plain work' }],
    });
    expect(prompt).toContain('- plain-skill: Plain work');
    expect(prompt).not.toContain('plain-skill (plain-skill)');
  });

  it('omits the section entirely when no skills exist', () => {
    expect(buildSystemPrompt(baseInput)).not.toContain('# Skills');
    expect(buildSystemPrompt({ ...baseInput, skills: [] })).not.toContain('# Skills');
  });

  it.skipIf(!procfsAvailable)('renders the section through run deps via systemContent', () => {
    writeSkill();
    const { skills } = loadWorkspaceSkills(workspace);
    const deps = {
      sessionId: 's1',
      prompt: 'go',
      llm: { stream: async function* () {} } as never,
      model: 'test-model',
      permissionMode: 'auto',
      workspace,
      dataDir: workspace,
      signal: new AbortController().signal,
      emit: () => undefined,
      requestApproval: async () => ({ decision: 'allow' }),
      askUser: async () => '',
      skills,
    } as unknown as RunDeps;
    const ctx: PromptContext = {
      deps,
      toolIndex: '',
      git: { isRepo: false, branch: null, status: [], recentCommits: [] },
      instructions: null,
      todos: [],
    };
    const prompt = systemContent(ctx);
    expect(prompt).toContain('# Skills');
    expect(prompt).toContain('- code-review (Code Review): Reviews diffs for correctness');
    expect(prompt).not.toContain('SECRET_BODY_MARKER');
  });
});
