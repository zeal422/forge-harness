import { z } from 'zod';
import { findSkill } from '../agent/skills';
import {
  ToolInputError,
  text,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from './types';

const skillSchema = z.object({
  name: z.string().trim().min(1).max(64),
});

/**
 * Loads one snapshot skill by id. The output (body, base directory, and
 * supporting file paths) flows through the normal tool-result redaction
 * path: this tool is deliberately not redaction exempt, unlike an
 * explicit read_file the user asked to see verbatim.
 */
export const skillTool: ToolDefinition = {
  name: 'skill',
  label: 'Load skill',
  description:
    'Load a workspace skill from .forge/skills by id. Use it when a task matches a skill listed in the system prompt: the result carries the full instructions, the skill base directory, and supporting file paths (contents are not read, use read_file for a specific file).',
  risk: 'read',
  parameters: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Skill id, exactly as listed in the system prompt Skills section.',
      },
    },
    required: ['name'],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const parsed = skillSchema.safeParse(args);
    if (!parsed.success) {
      throw new ToolInputError(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    const skills = ctx.skills ?? [];
    if (skills.length === 0) {
      throw new ToolInputError(
        'No workspace skills are available in this run. Skills live at .forge/skills/<id>/SKILL.md in the workspace.',
      );
    }
    const skill = findSkill(skills, parsed.data.name);
    if (!skill) {
      throw new ToolInputError(
        `Unknown skill "${parsed.data.name}". Available skills: ${skills.map((item) => item.id).join(', ')}.`,
      );
    }
    const files =
      skill.files.length > 0 ? skill.files.map((file) => `- ${file}`).join('\n') : 'none';
    const output = [
      `Skill "${skill.id}"${skill.name !== skill.id ? ` (${skill.name})` : ''}`,
      `Base directory: ${skill.directory}`,
      '',
      skill.instructions,
      '',
      'Supporting files:',
      files,
    ].join('\n');
    return text(output, {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      baseDir: skill.directory,
      files: skill.files,
    });
  },
};
