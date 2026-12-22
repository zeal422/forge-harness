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

/** The in-progress command token while the user is still typing the command
 * name: the value starts with `/` and contains no whitespace yet (no args,
 * no multi-line text). Returns the lowercased token including the slash. */
export function slashPaletteToken(value: string): string | null {
  if (!value.startsWith('/') || /\s/.test(value)) return null;
  return value.toLowerCase();
}

/** Commands whose name starts with the typed token prefix (`/` alone matches all). */
export function filterSlashCommands(token: string): SlashCommand[] {
  const prefix = token.startsWith('/') ? token.slice(1).toLowerCase() : token.toLowerCase();
  return SLASH_COMMANDS.filter((command) => command.name.startsWith(prefix));
}

/** True when the typed token already names a whole command, so Enter must
 * execute it as before instead of completing the highlighted suggestion. */
export function isExactSlashToken(value: string): boolean {
  const token = slashPaletteToken(value);
  if (!token) return false;
  return SLASH_COMMANDS.some((command) => `/${command.name}` === token);
}

/** Text inserted by selecting a suggestion: a trailing space when the
 * command takes arguments, so the user can type them next. */
export function slashCompletion(command: SlashCommand): string {
  return command.args ? `/${command.name} ` : `/${command.name}`;
}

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
