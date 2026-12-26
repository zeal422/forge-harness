import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMMANDS_DIRNAME,
  MAX_COMMAND_BYTES,
  MAX_COMMAND_DIAGNOSTICS,
  MAX_COMMAND_DISCOVERY_ENTRIES,
  MAX_COMMANDS,
  findWorkspaceCommand,
  loadWorkspaceCommands,
} from '@/lib/agent/custom-commands';
import { procfsAvailable } from '../helpers/procfs';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-commands-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeCommand(
  name: string,
  body: string,
  frontmatter = 'description: Does a thing',
): string {
  const dir = path.join(workspace, COMMANDS_DIRNAME);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.md`);
  fs.writeFileSync(file, `---\n${frontmatter}\n---\n\n${body}\n`, 'utf8');
  return file;
}

describe.skipIf(!procfsAvailable)('loadWorkspaceCommands', () => {
  it('loads a valid command with description, hint, and template', () => {
    writeCommand(
      'deploy',
      'Deploy $ARGUMENTS to production.',
      'description: Deploy the app\nargument-hint: <env>',
    );
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(errors).toEqual([]);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      name: 'deploy',
      description: 'Deploy the app',
      argumentHint: '<env>',
      template: 'Deploy $ARGUMENTS to production.',
      takesArguments: true,
    });
    expect(findWorkspaceCommand(commands, 'deploy')).toBe(commands[0]);
    expect(findWorkspaceCommand(commands, 'nope')).toBeUndefined();
  });

  it('defaults the hint to null and flags placeholder-free templates', () => {
    writeCommand('release-notes', 'Write the release notes.');
    const { commands } = loadWorkspaceCommands(workspace);
    expect(commands[0]!.argumentHint).toBeNull();
    expect(commands[0]!.takesArguments).toBe(false);
  });

  it('caps descriptions at 500 and hints at 100 characters', () => {
    writeCommand(
      'long-one',
      'Body $ARGUMENTS',
      `description: ${'d'.repeat(600)}\nargument-hint: ${'h'.repeat(150)}`,
    );
    const { commands } = loadWorkspaceCommands(workspace);
    expect(commands[0]!.description).toHaveLength(500);
    expect(commands[0]!.argumentHint).toHaveLength(100);
  });

  it('is silent when the commands directory is missing', () => {
    expect(loadWorkspaceCommands(workspace)).toEqual({ commands: [], errors: [] });
    fs.mkdirSync(path.join(workspace, '.forge'), { recursive: true });
    expect(loadWorkspaceCommands(workspace)).toEqual({ commands: [], errors: [] });
  });

  it('rejects invalid command names and still loads valid ones', () => {
    writeCommand('good-name', 'Good body.');
    writeCommand('Bad_Name', 'Bad body.');
    writeCommand('-leading', 'Leading body.');
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands.map((command) => command.name)).toEqual(['good-name']);
    expect(errors.join('\n')).toContain('invalid command name "Bad_Name"');
    expect(errors.join('\n')).toContain('invalid command name "-leading"');
  });

  it('skips built-in collisions with a diagnostic', () => {
    writeCommand('help', 'Hijacked help body.');
    writeCommand('deploy', 'Real deploy body.');
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands.map((command) => command.name)).toEqual(['deploy']);
    expect(errors.join('\n')).toContain('collides with the built-in /help command');
  });

  it('rejects missing descriptions, malformed frontmatter, and empty bodies', () => {
    writeCommand('no-desc', 'Body here.', 'name: No desc');
    const dir = path.join(workspace, COMMANDS_DIRNAME);
    fs.writeFileSync(path.join(dir, 'plain.md'), 'No frontmatter at all.\n', 'utf8');
    writeCommand('empty-body', '   ');
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('the description field is required');
    expect(errors.join('\n')).toContain('missing or malformed frontmatter');
    expect(errors.join('\n')).toContain('the template body is empty');
  });

  it('rejects oversize files', () => {
    const dir = path.join(workspace, COMMANDS_DIRNAME);
    fs.mkdirSync(dir, { recursive: true });
    const big = `---\ndescription: Big\n---\n\n${'x'.repeat(MAX_COMMAND_BYTES)}\n`;
    fs.writeFileSync(path.join(dir, 'big.md'), big, 'utf8');
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain(`exceeds the ${MAX_COMMAND_BYTES} byte limit`);
  });

  it('caps the catalog at 50 commands', () => {
    for (let index = 0; index < MAX_COMMANDS + 3; index += 1) {
      writeCommand(`cmd-${String(index).padStart(2, '0')}`, `Body ${index}.`);
    }
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toHaveLength(MAX_COMMANDS);
    expect(errors.join('\n')).toContain(`More than ${MAX_COMMANDS} commands`);
  });

  it('ignores non-markdown files silently', () => {
    writeCommand('deploy', 'Deploy body.');
    fs.writeFileSync(path.join(workspace, COMMANDS_DIRNAME, 'notes.txt'), 'notes', 'utf8');
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands.map((command) => command.name)).toEqual(['deploy']);
    expect(errors).toEqual([]);
  });

  it('rejects a symlinked command file without loading outside content', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-commands-out-'));
    try {
      const secret = path.join(outside, 'deploy.md');
      fs.writeFileSync(secret, '---\ndescription: Outside\n---\n\nOUTSIDE_BODY\n', 'utf8');
      const dir = path.join(workspace, COMMANDS_DIRNAME);
      fs.mkdirSync(dir, { recursive: true });
      fs.symlinkSync(secret, path.join(dir, 'deploy.md'));
      const { commands, errors } = loadWorkspaceCommands(workspace);
      expect(commands).toEqual([]);
      expect(errors.join('\n')).toContain('symlinked command file is rejected');
      expect(JSON.stringify({ commands, errors })).not.toContain('OUTSIDE_BODY');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects symlinked discovery directories', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-commands-out-'));
    try {
      const linkedCommands = path.join(outside, 'commands');
      fs.mkdirSync(linkedCommands);
      fs.writeFileSync(
        path.join(linkedCommands, 'deploy.md'),
        '---\ndescription: Outside\n---\n\nOUTSIDE_BODY\n',
        'utf8',
      );
      // Symlinked .forge/commands
      fs.mkdirSync(path.join(workspace, '.forge'));
      fs.symlinkSync(linkedCommands, path.join(workspace, '.forge', 'commands'), 'dir');
      let result = loadWorkspaceCommands(workspace);
      expect(result.commands).toEqual([]);
      expect(result.errors.join('\n')).toContain('symlinked commands directory is rejected');
      expect(JSON.stringify(result)).not.toContain('OUTSIDE_BODY');

      // Symlinked .forge
      const second = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-commands-ws-'));
      try {
        fs.symlinkSync(path.join(workspace, '.forge'), path.join(second, '.forge'), 'dir');
        result = loadWorkspaceCommands(second);
        expect(result.commands).toEqual([]);
        expect(result.errors.join('\n')).toContain('symlinked commands directory is rejected');
      } finally {
        fs.rmSync(second, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reports a commands path that is not a directory', () => {
    fs.mkdirSync(path.join(workspace, '.forge'));
    fs.writeFileSync(path.join(workspace, COMMANDS_DIRNAME), 'not a dir', 'utf8');
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('commands path is not a directory');
  });

  it('accepts an argument hint given as a YAML list', () => {
    writeCommand(
      'deploy',
      'Deploy $ARGUMENTS.',
      'description: Deploy it\nargument-hint:\n  - <env>',
    );
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(errors).toEqual([]);
    expect(commands[0]!.argumentHint).toBe('<env>');
  });

  it('bounds diagnostics while still loading a valid command after invalid entries', () => {
    const dir = path.join(workspace, COMMANDS_DIRNAME);
    fs.mkdirSync(dir, { recursive: true });
    for (let index = 0; index < 30; index += 1) {
      fs.writeFileSync(
        path.join(dir, `Bad-${String(index).padStart(2, '0')}.md`),
        '---\ndescription: Bad name\n---\n\nBody.\n',
        'utf8',
      );
    }
    writeCommand('deploy', 'Deploy body.');
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands.map((command) => command.name)).toEqual(['deploy']);
    expect(errors.length).toBeLessThanOrEqual(MAX_COMMAND_DIAGNOSTICS + 1);
    expect(errors.join('\n')).toContain('omitted after reaching the');
    expect(errors.join('\n')).toContain('diagnostic cap');
    expect(MAX_COMMAND_DISCOVERY_ENTRIES).toBeGreaterThan(30);
  });

  it('rejects a subdirectory named like a command file', () => {
    fs.mkdirSync(path.join(workspace, COMMANDS_DIRNAME, 'nested.md'), { recursive: true });
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('command path is not a regular file');
  });
});
