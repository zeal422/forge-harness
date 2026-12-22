import { describe, expect, it } from 'vitest';
import {
  filterSlashCommands,
  INIT_PROMPT,
  isExactSlashToken,
  parseSlashCommand,
  slashCompletion,
  slashPaletteToken,
  SLASH_COMMANDS,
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

  it('offers every command for a bare slash, filtered by prefix', () => {
    expect(filterSlashCommands('/')).toHaveLength(SLASH_COMMANDS.length);
    expect(filterSlashCommands('/he').map((command) => command.name)).toEqual(['help']);
    expect(filterSlashCommands('/MO').map((command) => command.name)).toEqual(['mode', 'model']);
    expect(filterSlashCommands('/zzz')).toEqual([]);
  });

  it('only offers the palette while the command token is being typed', () => {
    expect(slashPaletteToken('/')).toBe('/');
    expect(slashPaletteToken('/He')).toBe('/he');
    expect(slashPaletteToken('hello')).toBeNull();
    expect(slashPaletteToken(' /he')).toBeNull();
    expect(slashPaletteToken('/mode pl')).toBeNull();
    expect(slashPaletteToken('/he\nnext')).toBeNull();
  });

  it('distinguishes an exact command token from a partial completion', () => {
    expect(isExactSlashToken('/help')).toBe(true);
    expect(isExactSlashToken('/HELP')).toBe(true);
    expect(isExactSlashToken('/mode')).toBe(true);
    expect(isExactSlashToken('/hel')).toBe(false);
    expect(isExactSlashToken('/mode ')).toBe(false);
    expect(isExactSlashToken('/mode plan')).toBe(false);
  });

  it('completes with a trailing space only for commands that take args', () => {
    const byName = new Map(SLASH_COMMANDS.map((command) => [command.name, command]));
    expect(slashCompletion(byName.get('help')!)).toBe('/help');
    expect(slashCompletion(byName.get('mode')!)).toBe('/mode ');
    expect(slashCompletion(byName.get('model')!)).toBe('/model ');
    expect(slashCompletion(byName.get('provider')!)).toBe('/provider ');
    expect(slashCompletion(byName.get('abort')!)).toBe('/abort');
  });

  it('ships an init prompt that directs the agent to inspect before writing', () => {
    expect(INIT_PROMPT).toContain('AGENTS.md');
    expect(INIT_PROMPT).toContain('Explore the project first');
    expect(INIT_PROMPT).toContain('Do not invent commands');
  });
});
