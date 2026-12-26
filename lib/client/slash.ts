/** Slash commands typed into the composer. Parsed client-side; /compact and
 * /init reach the server, the rest are pure UI actions. */

export interface SlashCommand {
  name: string;
  args?: string;
  description: string;
  /** True for workspace custom commands (`.forge/commands/<name>.md`). */
  custom?: boolean;
}

/** Palette metadata for one custom command, as served by the workspace API. */
export interface CustomSlashCommandInfo {
  name: string;
  description: string;
  argumentHint: string | null;
  takesArguments: boolean;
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
  | { kind: 'command'; command: SlashCommand; args: string }
  | { kind: 'custom'; command: SlashCommand; args: string }
  | { kind: 'unknown'; name: string };

/** Built-ins first, then customs whose name no built-in claims (the server
 * loader already drops collisions; this keeps the palette collision-free
 * even with a stale or hostile list). */
export function mergeSlashCommands(customCommands: readonly SlashCommand[] = []): SlashCommand[] {
  const taken = new Set(SLASH_COMMANDS.map((command) => command.name));
  const customs = customCommands.filter((command) => {
    if (taken.has(command.name)) return false;
    taken.add(command.name);
    return true;
  });
  return [...SLASH_COMMANDS, ...customs];
}

/** Maps API palette metadata onto a palette row: the argument hint is the
 * displayed/completed args text, falling back to a generic placeholder so
 * argument-taking customs still complete with a trailing space. */
export function toCustomSlashCommand(info: CustomSlashCommandInfo): SlashCommand {
  const args = info.argumentHint ?? (info.takesArguments ? '<arguments>' : undefined);
  return {
    name: info.name,
    description: info.description,
    custom: true,
    ...(args ? { args } : {}),
  };
}

export function toCustomSlashCommands(infos: readonly CustomSlashCommandInfo[]): SlashCommand[] {
  return infos.map(toCustomSlashCommand);
}

/**
 * Expands a custom command template. Every literal `$ARGUMENTS` becomes the
 * raw argument string (leading whitespace already trimmed by the parser,
 * inner spacing and newlines preserved); other `$` tokens stay untouched.
 * Without a placeholder, supplied arguments are appended after a blank line
 * so they are never dropped; with no arguments the placeholder expands to
 * the empty string.
 */
export function expandSlashTemplate(template: string, args: string): string {
  if (template.includes('$ARGUMENTS')) {
    return template.split('$ARGUMENTS').join(args);
  }
  return args ? `${template}\n\n${args}` : template;
}

/** The in-progress command token while the user is still typing the command
 * name: the value starts with `/` and contains no whitespace yet (no args,
 * no multi-line text). Returns the lowercased token including the slash. */
export function slashPaletteToken(value: string): string | null {
  if (!value.startsWith('/') || /\s/.test(value)) return null;
  return value.toLowerCase();
}

/** Commands whose name starts with the typed token prefix (`/` alone matches all). */
export function filterSlashCommands(
  token: string,
  customCommands: readonly SlashCommand[] = [],
): SlashCommand[] {
  const prefix = token.startsWith('/') ? token.slice(1).toLowerCase() : token.toLowerCase();
  return mergeSlashCommands(customCommands).filter((command) => command.name.startsWith(prefix));
}

/** True when the typed token already names a whole command, so Enter must
 * execute it as before instead of completing the highlighted suggestion. */
export function isExactSlashToken(
  value: string,
  customCommands: readonly SlashCommand[] = [],
): boolean {
  const token = slashPaletteToken(value);
  if (!token) return false;
  return mergeSlashCommands(customCommands).some((command) => `/${command.name}` === token);
}

/** Text inserted by selecting a suggestion: a trailing space when the
 * command takes arguments, so the user can type them next. */
export function slashCompletion(command: SlashCommand): string {
  return command.args ? `/${command.name} ` : `/${command.name}`;
}

/** Parses "/name args..." into a known command, an unknown name, or null
 * when the input is not a slash command at all. The argument string is the
 * raw remainder after the name token: the whitespace run separating name
 * and arguments is consumed, inner spacing and newlines are preserved.
 * Built-ins win over customs on a name collision, matching the loader. */
export function parseSlashCommand(
  input: string,
  customCommands: readonly SlashCommand[] = [],
): ParsedSlash | null {
  // Only leading whitespace is dropped: trailing spaces and newlines in
  // the argument string are part of what the user typed and must survive
  // into expansion verbatim.
  const trimmed = input.trimStart();
  if (!trimmed.startsWith('/')) return null;
  const match = trimmed.match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  if (!name) return null;
  const args = match[2] ?? '';
  const command = SLASH_COMMANDS.find((candidate) => candidate.name === name);
  if (command) return { kind: 'command', command, args };
  const custom = customCommands.find((candidate) => candidate.name === name);
  if (custom) return { kind: 'custom', command: custom, args };
  return { kind: 'unknown', name };
}
