/**
 * Custom slash commands: `.forge/commands/<name>.md` files with YAML
 * frontmatter, expanded into a prompt when the user invokes `/name` in the
 * composer. The palette and /help list names, descriptions, and argument
 * hints only; templates stay server-side and are re-read and re-validated
 * at invoke time through the expand route, so a file changed or removed
 * since the palette loaded can never run stale content.
 *
 * Reads use the same descriptor-bound boundary as runtime skills: the
 * opened descriptor must carry the pre-open stat's device/inode identity
 * and its own /proc/self/fd link must name the exact expected file path.
 * Without readable procfs the read fails closed instead of falling back
 * to path-only checks a swap could race.
 */
import fs from 'node:fs';
import path from 'node:path';
import { SLASH_COMMANDS } from '../client/slash';
import { isPathInsideOrEqual } from '../workspace';
import { parseFrontmatter } from './agents';
import { SKILL_ID_PATTERN } from './skills';
import { closeGuarded, errorText, fdLinkPath, resolveLink } from './skill-walk';

export const COMMANDS_DIRNAME = '.forge/commands';
export const MAX_COMMANDS = 50;
export const MAX_COMMAND_BYTES = 32 * 1024;
export const MAX_COMMAND_DESCRIPTION_CHARS = 500;
export const MAX_COMMAND_HINT_CHARS = 100;
/** Total directory entries discovery visits before stopping (valid or not). */
export const MAX_COMMAND_DISCOVERY_ENTRIES = 500;
/** Loader diagnostics kept per load; further problems collapse to one summary. */
export const MAX_COMMAND_DIAGNOSTICS = 20;
/** Command names share the skill id convention: lowercase kebab-case. */
export const COMMAND_NAME_PATTERN = SKILL_ID_PATTERN;

const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;

export interface WorkspaceCustomCommand {
  name: string;
  description: string;
  /** Frontmatter `argument-hint`, capped; null when absent. */
  argumentHint: string | null;
  /** Prompt template (frontmatter body); every `$ARGUMENTS` expands at invoke. */
  template: string;
  /** True when the template contains a `$ARGUMENTS` placeholder. */
  takesArguments: boolean;
  /** Absolute path of the source file, for error messages. */
  file: string;
}

export interface LoadedCustomCommands {
  commands: WorkspaceCustomCommand[];
  /** Human-readable problems per file; invocation continues with valid ones. */
  errors: string[];
}

type CommandRead = { text: string } | { error: string };

/**
 * Reads a command file through an opened descriptor bound to the pre-open
 * stat, mirroring the skill reader: O_NOFOLLOW refuses a final-component
 * symlink swap, the dev/ino match refuses an inode swap, and the
 * descriptor link must name the exact expected file path, which refuses
 * a parent-directory swap. Without readable procfs the read fails closed.
 */
function readCommandFile(
  fileAbs: string,
  realCommandsDir: string,
  expected: fs.Stats,
): CommandRead {
  let resolved: string;
  try {
    resolved = fs.realpathSync(fileAbs);
  } catch {
    return { error: 'could not be resolved inside the commands directory.' };
  }
  if (!isPathInsideOrEqual(realCommandsDir, resolved)) {
    return { error: 'resolves outside the commands directory.' };
  }
  let fd: number;
  try {
    // O_NONBLOCK so a FIFO swapped in at the path cannot hang the load;
    // O_NOFOLLOW so a swapped-in symlink cannot redirect the read.
    fd = fs.openSync(
      /*turbopackIgnore: true*/ fileAbs,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NO_FOLLOW,
    );
  } catch (error) {
    return { error: `could not be opened safely (${errorText(error)}).` };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { error: 'is not a regular file.' };
    if (stat.dev !== expected.dev || stat.ino !== expected.ino) {
      return { error: 'changed on disk during load.' };
    }
    if (stat.size > MAX_COMMAND_BYTES) {
      return { error: `exceeds the ${MAX_COMMAND_BYTES} byte limit.` };
    }
    const link = fdLinkPath(fd);
    if (link === null) {
      // Path-only re-resolution is not descriptor-bound proof: a swap
      // between stat, open, and re-resolution could agree with itself
      // while the descriptor holds outside content. Fail closed.
      return { error: 'requires readable /proc/self/fd to verify the opened file.' };
    }
    if (
      resolveLink(link, path.dirname(fileAbs)) !==
      path.join(realCommandsDir, path.basename(fileAbs))
    ) {
      return { error: 'resolves outside the commands directory.' };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= MAX_COMMAND_BYTES) {
      const want = Math.min(MAX_COMMAND_BYTES + 1 - total, 8192);
      const buffer = Buffer.alloc(want);
      const read = fs.readSync(fd, buffer, 0, want, total);
      if (read === 0) break;
      chunks.push(buffer.subarray(0, read));
      total += read;
    }
    if (total > MAX_COMMAND_BYTES) {
      return { error: `exceeds the ${MAX_COMMAND_BYTES} byte limit.` };
    }
    return { text: Buffer.concat(chunks).toString('utf8') };
  } catch {
    return { error: 'could not be read.' };
  } finally {
    closeGuarded(fd);
  }
}

/**
 * Loads every `.forge/commands/<name>.md` in the workspace. Invalid files
 * are reported as errors and skipped; builtin names always win, so a
 * colliding custom file is skipped with a diagnostic. A missing directory
 * yields an empty set with no errors, while any other discovery failure
 * (an unreadable `.forge` or commands root, an unresolvable realpath) is
 * reported instead of being silently treated as missing.
 */
export function loadWorkspaceCommands(
  workspace: string,
  builtinNames: ReadonlySet<string> = new Set(SLASH_COMMANDS.map((command) => command.name)),
): LoadedCustomCommands {
  const errors: string[] = [];
  // Symlinked path components are rejected before any read: following
  // `.forge` or `.forge/commands` outward would anchor discovery outside
  // the workspace the containment checks below compare against.
  let commandsStat!: fs.Stats;
  for (const rel of ['.forge', COMMANDS_DIRNAME]) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(path.join(workspace, rel));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { commands: [], errors: [] };
      }
      return {
        commands: [],
        errors: [`${rel}: could not be read (${errorText(error)}).`],
      };
    }
    if (stat.isSymbolicLink()) {
      return { commands: [], errors: [`${rel}: symlinked commands directory is rejected.`] };
    }
    if (!stat.isDirectory()) {
      return { commands: [], errors: [`${rel}: commands path is not a directory.`] };
    }
    if (rel === COMMANDS_DIRNAME) commandsStat = stat;
  }
  let realWorkspace: string;
  try {
    realWorkspace = fs.realpathSync(workspace);
  } catch (error) {
    return {
      commands: [],
      errors: [
        `${COMMANDS_DIRNAME}: commands directory could not be resolved inside the workspace (${errorText(error)}).`,
      ],
    };
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.join(workspace, COMMANDS_DIRNAME));
  } catch (error) {
    return {
      commands: [],
      errors: [
        `${COMMANDS_DIRNAME}: commands directory could not be resolved inside the workspace (${errorText(error)}).`,
      ],
    };
  }
  if (realRoot !== path.join(realWorkspace, COMMANDS_DIRNAME)) {
    return {
      commands: [],
      errors: [`${COMMANDS_DIRNAME}: commands directory resolves outside the workspace.`],
    };
  }
  // Bounded diagnostics: past the cap, further problems collapse into a
  // single summary line instead of growing the errors array without end.
  let diagnosticsTruncated = false;
  const pushError = (message: string): void => {
    if (errors.length < MAX_COMMAND_DIAGNOSTICS) {
      errors.push(message);
    } else if (!diagnosticsTruncated) {
      diagnosticsTruncated = true;
      errors.push(
        `More command problems were omitted after reaching the ${MAX_COMMAND_DIAGNOSTICS} diagnostic cap.`,
      );
    }
  };

  // Enumerate through a descriptor pinned to the verified commands
  // directory: a swap after the checks above can redirect the path, but
  // the opened descriptor still names the directory that was verified.
  // Without readable procfs that proof is unavailable, so fail closed.
  let rootFd: number;
  try {
    rootFd = fs.openSync(
      /*turbopackIgnore: true*/ path.join(workspace, COMMANDS_DIRNAME),
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NONBLOCK | NO_FOLLOW,
    );
  } catch (error) {
    return {
      commands: [],
      errors: [
        `${COMMANDS_DIRNAME}: commands directory could not be opened safely (${errorText(error)}).`,
      ],
    };
  }
  const entries: fs.Dirent[] = [];
  let listingTruncated = false;
  try {
    const rootStatNow = fs.fstatSync(rootFd);
    if (
      !rootStatNow.isDirectory() ||
      rootStatNow.dev !== commandsStat.dev ||
      rootStatNow.ino !== commandsStat.ino
    ) {
      return {
        commands: [],
        errors: [`${COMMANDS_DIRNAME}: commands directory changed on disk during load.`],
      };
    }
    const link = fdLinkPath(rootFd);
    if (link === null) {
      return {
        commands: [],
        errors: [
          `${COMMANDS_DIRNAME}: commands directory requires readable /proc/self/fd to verify the directory.`,
        ],
      };
    }
    if (resolveLink(link, realRoot) !== realRoot) {
      return {
        commands: [],
        errors: [`${COMMANDS_DIRNAME}: commands directory resolves outside the workspace.`],
      };
    }
    const dir = fs.opendirSync(`/proc/self/fd/${rootFd}`);
    try {
      for (;;) {
        const entry = dir.readSync();
        if (!entry) break;
        if (entries.length >= MAX_COMMAND_DISCOVERY_ENTRIES) {
          listingTruncated = true;
          break;
        }
        entries.push(entry);
      }
    } finally {
      try {
        dir.closeSync();
      } catch {
        // Close guard: a close failure must not mask the listing result.
      }
    }
  } catch (error) {
    return {
      commands: [],
      errors: [`${COMMANDS_DIRNAME}: could not be read (${errorText(error)}).`],
    };
  } finally {
    closeGuarded(rootFd);
  }
  if (listingTruncated) {
    pushError(
      `${COMMANDS_DIRNAME}: directory listing exceeded the ${MAX_COMMAND_DISCOVERY_ENTRIES} entry discovery budget; remaining entries were ignored.`,
    );
  }

  const commands: WorkspaceCustomCommand[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.name.endsWith('.md')) continue;
    const relFile = `${COMMANDS_DIRNAME}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      pushError(`${relFile}: symlinked command file is rejected.`);
      continue;
    }
    if (!entry.isFile()) {
      pushError(`${relFile}: command path is not a regular file.`);
      continue;
    }
    const name = entry.name.slice(0, -'.md'.length);
    if (!COMMAND_NAME_PATTERN.test(name)) {
      pushError(
        `${relFile}: invalid command name "${name}"; must match ${COMMAND_NAME_PATTERN.source}.`,
      );
      continue;
    }
    if (builtinNames.has(name)) {
      pushError(`${relFile}: collides with the built-in /${name} command and is ignored.`);
      continue;
    }
    if (commands.length >= MAX_COMMANDS) {
      pushError(`More than ${MAX_COMMANDS} commands in ${COMMANDS_DIRNAME}; ignoring the rest.`);
      break;
    }
    const fileAbs = path.join(workspace, COMMANDS_DIRNAME, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(fileAbs);
    } catch {
      pushError(`${relFile}: could not be read.`);
      continue;
    }
    if (stat.isSymbolicLink()) {
      pushError(`${relFile}: symlinked command file is rejected.`);
      continue;
    }
    if (!stat.isFile()) {
      pushError(`${relFile}: command path is not a regular file.`);
      continue;
    }
    if (stat.size > MAX_COMMAND_BYTES) {
      pushError(`${relFile}: exceeds the ${MAX_COMMAND_BYTES} byte limit.`);
      continue;
    }
    const read = readCommandFile(fileAbs, realRoot, stat);
    if ('error' in read) {
      pushError(`${relFile}: ${read.error}`);
      continue;
    }
    const parsed = parseFrontmatter(read.text);
    if (!parsed) {
      pushError(
        `${relFile}: missing or malformed frontmatter (must start with --- and close with ---).`,
      );
      continue;
    }
    const description = String(parsed.fields.description ?? '').trim();
    if (!description) {
      pushError(`${relFile}: the description field is required.`);
      continue;
    }
    if (!parsed.body) {
      pushError(`${relFile}: the template body is empty.`);
      continue;
    }
    const hintRaw = parsed.fields['argument-hint'];
    const hintText = String(Array.isArray(hintRaw) ? (hintRaw[0] ?? '') : (hintRaw ?? '')).trim();
    commands.push({
      name,
      description: description.slice(0, MAX_COMMAND_DESCRIPTION_CHARS),
      argumentHint: hintText ? hintText.slice(0, MAX_COMMAND_HINT_CHARS) : null,
      template: parsed.body,
      takesArguments: parsed.body.includes('$ARGUMENTS'),
      file: fileAbs,
    });
  }
  return { commands, errors };
}

/** Finds a custom command by exact name (names are lowercase by construction). */
export function findWorkspaceCommand(
  commands: readonly WorkspaceCustomCommand[],
  name: string,
): WorkspaceCustomCommand | undefined {
  return commands.find((command) => command.name === name.trim());
}
