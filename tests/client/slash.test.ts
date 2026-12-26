import { describe, expect, it } from 'vitest';
import {
  expandSlashTemplate,
  filterSlashCommands,
  INIT_PROMPT,
  isExactSlashToken,
  mergeSlashCommands,
  parseSlashCommand,
  slashCompletion,
  slashPaletteToken,
  SLASH_COMMANDS,
  toCustomSlashCommand,
  toCustomSlashCommands,
  type SlashCommand,
} from '@/lib/client/slash';

const customDeploy: SlashCommand = {
  name: 'deploy',
  description: 'Deploy it',
  args: '<env>',
  custom: true,
};
const customNotes: SlashCommand = { name: 'notes', description: 'Write notes', custom: true };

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
    // Trailing whitespace is part of the typed arguments and survives.
    expect(model).toMatchObject({ kind: 'command', args: 'glm-4-plus  ' });
    expect(parseSlashCommand('/compact   ')).toEqual({
      kind: 'command',
      command: expect.objectContaining({ name: 'compact' }),
      args: '',
    });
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
    expect(filterSlashCommands('he').map((command) => command.name)).toEqual(['help']);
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

  it('merges customs after built-ins and drops collisions and duplicates', () => {
    const merged = mergeSlashCommands([
      customDeploy,
      { name: 'help', description: 'Hijack', custom: true },
      customDeploy,
      customNotes,
    ]);
    expect(merged.slice(0, SLASH_COMMANDS.length)).toEqual(SLASH_COMMANDS);
    expect(merged.filter((command) => command.name === 'help')).toHaveLength(1);
    expect(merged.filter((command) => command.name === 'deploy')).toHaveLength(1);
    expect(merged.map((command) => command.name).slice(-2)).toEqual(['deploy', 'notes']);
  });

  it('filters customs by prefix alongside built-ins', () => {
    expect(filterSlashCommands('/de', [customDeploy, customNotes]).map((c) => c.name)).toEqual([
      'deploy',
    ]);
    expect(filterSlashCommands('/', [customDeploy])).toHaveLength(SLASH_COMMANDS.length + 1);
    expect(isExactSlashToken('/deploy', [customDeploy])).toBe(true);
    expect(isExactSlashToken('/dep', [customDeploy])).toBe(false);
    expect(isExactSlashToken('/deploy')).toBe(false);
  });

  it('completes customs with a trailing space only when they take arguments', () => {
    expect(slashCompletion(customDeploy)).toBe('/deploy ');
    expect(slashCompletion(customNotes)).toBe('/notes');
    expect(
      toCustomSlashCommand({
        name: 'ship',
        description: 'Ship it',
        argumentHint: null,
        takesArguments: true,
      }),
    ).toEqual({ name: 'ship', description: 'Ship it', custom: true, args: '<arguments>' });
    expect(
      toCustomSlashCommand({
        name: 'ship',
        description: 'Ship it',
        argumentHint: '<target>',
        takesArguments: false,
      }),
    ).toEqual({ name: 'ship', description: 'Ship it', custom: true, args: '<target>' });
    expect(
      toCustomSlashCommands([
        { name: 'ship', description: 'Ship it', argumentHint: null, takesArguments: false },
        { name: 'deploy', description: 'Deploy it', argumentHint: '<env>', takesArguments: true },
      ]),
    ).toEqual([
      { name: 'ship', description: 'Ship it', custom: true },
      { name: 'deploy', description: 'Deploy it', custom: true, args: '<env>' },
    ]);
  });

  it('parses custom commands with the raw argument remainder', () => {
    expect(parseSlashCommand('/deploy staging  now\nplease', [customDeploy])).toEqual({
      kind: 'custom',
      command: customDeploy,
      args: 'staging  now\nplease',
    });
    expect(parseSlashCommand('/deploy', [customDeploy])).toEqual({
      kind: 'custom',
      command: customDeploy,
      args: '',
    });
    // Built-ins win over a colliding custom entry.
    const colliding: SlashCommand = { name: 'help', description: 'Hijack', custom: true };
    expect(parseSlashCommand('/help', [colliding])).toMatchObject({
      kind: 'command',
      command: { name: 'help' },
    });
    expect(parseSlashCommand('/deploy prod')).toEqual({ kind: 'unknown', name: 'deploy' });
  });

  it('ships an init prompt that directs the agent to inspect before writing', () => {
    expect(INIT_PROMPT).toContain('AGENTS.md');
    expect(INIT_PROMPT).toContain('Explore the project first');
    expect(INIT_PROMPT).toContain('Do not invent commands');
  });
});

describe('parser-to-expansion trailing whitespace', () => {
  it('preserves trailing spaces and a trailing newline into the placeholder', () => {
    const parsed = parseSlashCommand('/deploy staging  \n', [customDeploy]);
    expect(parsed).toMatchObject({ kind: 'custom', args: 'staging  \n' });
    if (parsed?.kind !== 'custom') throw new Error('expected a custom parse');
    expect(expandSlashTemplate('Deploy $ARGUMENTS.', parsed.args)).toBe('Deploy staging  \n.');
  });

  it('preserves trailing whitespace in the no-placeholder append form', () => {
    const parsed = parseSlashCommand('/notes draft  \n', [customNotes]);
    if (parsed?.kind !== 'custom') throw new Error('expected a custom parse');
    expect(expandSlashTemplate('Write the notes.', parsed.args)).toBe(
      'Write the notes.\n\ndraft  \n',
    );
  });
});

describe('expandSlashTemplate', () => {
  it('substitutes every placeholder with the raw arguments', () => {
    expect(expandSlashTemplate('Deploy $ARGUMENTS to $ARGUMENTS.', 'staging  now')).toBe(
      'Deploy staging  now to staging  now.',
    );
  });

  it('expands the placeholder to empty when no arguments were supplied', () => {
    expect(expandSlashTemplate('Deploy $ARGUMENTS now.', '')).toBe('Deploy  now.');
  });

  it('preserves multiline arguments verbatim', () => {
    expect(expandSlashTemplate('Args:\n$ARGUMENTS', 'line one\nline two')).toBe(
      'Args:\nline one\nline two',
    );
  });

  it('appends supplied arguments after a blank line without a placeholder', () => {
    expect(expandSlashTemplate('Write the notes.', 'for the release')).toBe(
      'Write the notes.\n\nfor the release',
    );
    expect(expandSlashTemplate('Write the notes.', '')).toBe('Write the notes.');
  });

  it('leaves other dollar tokens untouched', () => {
    expect(expandSlashTemplate('Costs $5, uses $HOME and $ARGUMENTSX $1.', 'x')).toBe(
      'Costs $5, uses $HOME and xX $1.',
    );
  });
});
