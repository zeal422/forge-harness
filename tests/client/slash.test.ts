import { describe, expect, it } from 'vitest';
import {
  INIT_PROMPT,
  parseSlashCommand,
  SLASH_COMMANDS,
  SLASH_HELP_TEXT,
} from '@/lib/client/slash';

describe('parseSlashCommand', () => {
  it('returns null for plain messages', () => {
    expect(parseSlashCommand('fix the bug in parser.ts')).toBeNull();
    expect(parseSlashCommand('  ')).toBeNull();
    expect(parseSlashCommand('look at the /etc/hosts file')).toBeNull();
  });

  it('parses known commands with and without args', () => {
    const mode = parseSlashCommand('/mode plan');
    expect(mode).toEqual({
      kind: 'command',
      command: expect.objectContaining({ name: 'mode' }),
      args: 'plan',
    });

    const exportAll = parseSlashCommand('/export');
    expect(exportAll).toEqual({
      kind: 'command',
      command: expect.objectContaining({ name: 'export' }),
      args: '',
    });

    const compact = parseSlashCommand('   /compact   ');
    expect(compact).toEqual({
      kind: 'command',
      command: expect.objectContaining({ name: 'compact' }),
      args: '',
    });
  });

  it('is case-insensitive on the command name', () => {
    expect(parseSlashCommand('/HELP')).toEqual({
      kind: 'command',
      command: expect.objectContaining({ name: 'help' }),
      args: '',
    });
  });

  it('marks unknown commands instead of failing', () => {
    expect(parseSlashCommand('/deploy prod')).toEqual({ kind: 'unknown', name: 'deploy' });
  });

  it('treats a bare slash as no command', () => {
    expect(parseSlashCommand('/')).toBeNull();
    expect(parseSlashCommand('/ ')).toBeNull();
  });

  it('keeps multi-word arguments intact', () => {
    const model = parseSlashCommand('/model glm-4-plus  ');
    expect(model).toMatchObject({ kind: 'command', args: 'glm-4-plus' });
  });
});

describe('slash command registry', () => {
  it('covers every documented command with a description', () => {
    expect(SLASH_COMMANDS.length).toBeGreaterThanOrEqual(8);
    for (const command of SLASH_COMMANDS) {
      expect(command.name).toMatch(/^[a-z]+$/);
      expect(command.description.length).toBeGreaterThan(5);
    }
  });

  it('renders the help text with one line per command', () => {
    const lines = SLASH_HELP_TEXT.split('\n');
    expect(lines).toHaveLength(SLASH_COMMANDS.length);
    for (const line of lines) {
      expect(line).toMatch(/^\//);
    }
  });

  it('ships an init prompt that directs the agent to inspect before writing', () => {
    expect(INIT_PROMPT).toContain('AGENTS.md');
    expect(INIT_PROMPT).toContain('Explore the project first');
    expect(INIT_PROMPT).toContain('Do not invent commands');
  });
});
