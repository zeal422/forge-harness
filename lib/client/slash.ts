/** Slash commands typed into the composer. Parsed client-side; /compact and
 * /init reach the server, the rest are pure UI actions. */

export interface SlashCommand {
  name: string;
  args?: string;
  description: string;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'help', description: 'List the slash commands' },
  { name: 'compact', description: 'Summarize and drop older messages now to free context' },
  { name: 'export', description: 'Download the transcript as Markdown' },
  { name: 'mode', args: '<auto|default|plan>', description: 'Switch the permission mode' },
  { name: 'model', args: '<model-id>', description: 'Switch the model' },
  { name: 'provider', args: '<provider-id>', description: 'Switch the provider' },
  { name: 'abort', description: 'Abort the active run' },
  { name: 'init', description: 'Ask the agent to write an AGENTS.md for this workspace' },
];

export const SLASH_HELP_TEXT = SLASH_COMMANDS.map(
  (command) => `/${command.name}${command.args ? ` ${command.args}` : ''} · ${command.description}`,
).join('\n');

/** Prompt sent for /init. The agent explores the workspace and writes AGENTS.md
 * itself, so the file reflects the real project instead of a template. */
export const INIT_PROMPT = [
  'Write an AGENTS.md file at the root of this workspace for future agent sessions.',
  'Explore the project first: read the README if there is one, the package manifest,',
  'the build and test configuration, and skim the directory structure.',
  'The file should document, briefly and factually:',
  'what the project is, how to install, build and test it, the main directory layout,',
  'and any non-obvious conventions a coding agent must follow (lint rules, formatting,',
  'coverage thresholds, generated files it should not edit by hand).',
  'Keep it under 60 lines. Do not invent commands; only document what the repo actually uses.',
].join(' ');

export type ParsedSlash =
  { kind: 'command'; command: SlashCommand; args: string } | { kind: 'unknown'; name: string };

/** Parses "/name args..." into a known command, an unknown name, or null
 * when the input is not a slash command at all. */
export function parseSlashCommand(input: string): ParsedSlash | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith('/')) return null;
  // trimmed is non-empty, so the split always yields a head segment.
  const name = trimmed.split(/\s+/)[0]!.slice(1).toLowerCase();
  if (!name) return null;
  const command = SLASH_COMMANDS.find((candidate) => candidate.name === name);
  const args = trimmed.split(/\s+/).slice(1).join(' ');
  if (!command) return { kind: 'unknown', name };
  return { kind: 'command', command, args };
}
