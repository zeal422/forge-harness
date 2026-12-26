/**
 * Instruction discovery beyond the workspace root: one user-level global
 * file, plus nested instruction files in subdirectories. The root file and
 * LESSONS.md stay in prompts.ts because their readers carry the older
 * containment and tail-keeping contracts; this module owns the newer
 * path-based discovery and shares one bounded head reader across global,
 * nested, and rule files.
 *
 * The global file stays a plain platform-independent read. Nested
 * discovery is descriptor-bound like runtime skills: containment comes
 * from never following directory symlinks during the walk, refusing
 * symlinked files, opening with O_NOFOLLOW plus O_NONBLOCK so FIFOs
 * cannot block a load, rechecking realpath containment before each read,
 * and requiring the opened descriptor to link exactly to its expected
 * canonical path through readable /proc/self/fd. Without readable procfs
 * nested discovery fails closed with a config warning instead of loading
 * through path-only checks. Directory enumeration reads through pinned
 * descriptors capped at the remaining entry budget plus one probe and
 * closes every handle.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { enumerateDirectoryBounded, readBoundedHeadFile } from './bounded-io';

export { readBoundedHeadFile } from './bounded-io';
export type { BoundedHeadRead } from './bounded-io';

/** Instruction filenames checked in order; first non-empty regular file wins. */
export const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'] as const;

export const MAX_GLOBAL_INSTRUCTION_BYTES = 8 * 1024;
export const MAX_NESTED_FILES = 20;
export const MAX_NESTED_FILE_BYTES = 8 * 1024;
export const MAX_NESTED_TOTAL_BYTES = 32 * 1024;
export const MAX_NESTED_DEPTH = 8;
export const MAX_NESTED_DIRS = 2000;
export const MAX_NESTED_ENTRIES = 5000;
/** Diagnostics kept per nested load; further problems collapse to one summary. */
export const MAX_NESTED_DIAGNOSTICS = 20;

export const SKIPPED_INSTRUCTION_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.forge',
  'coverage',
  'dist',
  'build',
  'test-results',
  'playwright-report',
  '.turbo',
  '.cache',
  'out',
  'target',
  'vendor',
]);

export interface GlobalInstructionSource {
  env?: Record<string, string | undefined>;
  home?: string;
  cwd?: string;
}

export interface LoadedGlobalInstructions {
  /** Absolute path the content was read from. */
  path: string;
  content: string;
  truncated: boolean;
}

export interface LoadedNestedInstructions {
  /** POSIX-style directory relative to the workspace, for example `src/app`. */
  directory: string;
  file: (typeof INSTRUCTION_FILES)[number];
  content: string;
  truncated: boolean;
}

/**
 * Resolves the one user-level instructions file. An explicit
 * FORGE_GLOBAL_INSTRUCTIONS wins (relative paths resolve against cwd, a
 * leading ~/ expands against home); otherwise an absolute XDG_CONFIG_HOME
 * gives `<xdg>/forge/AGENTS.md`, and everything else falls back to
 * `<home>/.config/forge/AGENTS.md`. Env, home, and cwd are injectable so
 * tests never touch the developer's real global file.
 */
export function resolveGlobalInstructionsPath(source: GlobalInstructionSource = {}): string {
  const env = source.env ?? process.env;
  const home = source.home ?? os.homedir();
  const cwd = source.cwd ?? process.cwd();
  const explicit = env.FORGE_GLOBAL_INSTRUCTIONS;
  if (explicit) {
    if (explicit === '~') return path.resolve(home);
    if (explicit.startsWith('~/')) {
      return path.resolve(home, explicit.slice(2));
    }
    return path.resolve(cwd, explicit);
  }
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) {
    return path.join(xdg, 'forge', 'AGENTS.md');
  }
  return path.join(home, '.config', 'forge', 'AGENTS.md');
}

/**
 * Loads the global instructions file. A missing or empty file is silent; an
 * unreadable or non-regular file reports one diagnostic instead of looking
 * absent. The final symlink may be followed because the path is user-owned
 * dotfile configuration, never workspace input.
 */
export function loadGlobalInstructions(source: GlobalInstructionSource = {}): {
  global: LoadedGlobalInstructions | null;
  errors: string[];
} {
  const target = resolveGlobalInstructionsPath(source);
  const read = readBoundedHeadFile(target, MAX_GLOBAL_INSTRUCTION_BYTES, {
    followFinal: true,
  });
  if (read.kind === 'missing') return { global: null, errors: [] };
  if (read.kind === 'outside' || read.kind === 'unverified') {
    // Unreachable today: the global read passes no expectedPath binding.
    return {
      global: null,
      errors: [`Global instructions file ${target} resolves outside its expected path.`],
    };
  }
  if (read.kind === 'not-regular') {
    return {
      global: null,
      errors: [`Global instructions file ${target} is not a regular file.`],
    };
  }
  if (read.kind === 'error') {
    return {
      global: null,
      errors: [`Global instructions file ${target} could not be read (${read.message}).`],
    };
  }
  const content = read.text.trim();
  if (!content) return { global: null, errors: [] };
  return {
    global: { path: target, content, truncated: read.truncated },
    errors: [],
  };
}

/**
 * Walks workspace subdirectories for nested instruction files. Order is
 * deterministic (sorted entries, depth-first, parent before children) so a
 * deeper directory always renders after its shallower ancestors. Directory
 * symlinks are never followed and symlink or non-regular instruction files
 * are skipped for the next candidate name. Containment is rechecked by
 * realpath immediately before each read, and the opened descriptor is
 * bound to its expected canonical path before any byte is read, so a
 * directory swapped for a symlink after listing or right before the open
 * still cannot load outside content. Hitting the depth, directory, or entry cap, or finding an unreadable
 * directory, reports a diagnostic instead of silently looking like an
 * empty workspace.
 */
export function loadNestedInstructions(workspace: string): {
  nested: LoadedNestedInstructions[];
  errors: string[];
} {
  const errors: string[] = [];
  let diagnosticsTruncated = false;
  const pushError = (message: string): void => {
    if (errors.length < MAX_NESTED_DIAGNOSTICS) {
      errors.push(message);
    } else if (!diagnosticsTruncated) {
      diagnosticsTruncated = true;
      errors.push(
        `More nested instruction problems were omitted after reaching the ${MAX_NESTED_DIAGNOSTICS} diagnostic cap.`,
      );
    }
  };

  // Anchor for the pre-read containment check: the workspace root the
  // listed relative paths are expected to resolve back to, exactly.
  let realWorkspace: string | null = null;
  try {
    realWorkspace = fs.realpathSync(path.resolve(workspace));
  } catch {
    // The root listing below reports the failure; candidates never run.
  }

  const nested: LoadedNestedInstructions[] = [];
  let usedBytes = 0;
  let visitedDirs = 0;
  let seenEntries = 0;
  let depthLimitReported = false;
  let stopped = false;

  const visit = (dirAbs: string, relative: string, depth: number): void => {
    visitedDirs += 1;
    if (visitedDirs > MAX_NESTED_DIRS) {
      pushError(
        `Nested instruction discovery exceeded the ${MAX_NESTED_DIRS} directory budget; deeper directories were ignored.`,
      );
      stopped = true;
      return;
    }
    // Bounded enumeration through a validated directory handle: never
    // materialize more than the remaining shared entry budget plus one
    // probe entry, and never surface entry names from a directory whose
    // identity was not proven against the workspace root.
    const expectedDir =
      realWorkspace === null ? null : path.join(realWorkspace, ...relative.split('/'));
    const enumeration = enumerateDirectoryBounded(
      dirAbs,
      expectedDir,
      MAX_NESTED_ENTRIES - seenEntries,
    );
    if (enumeration.kind === 'outside') {
      pushError(
        `Nested instructions in ${relative || '.'}: directory resolves outside the workspace.`,
      );
      return;
    }
    if (enumeration.kind === 'unverified') {
      pushError(
        `Nested instructions in ${relative || '.'}: directory requires readable /proc/self/fd to verify the directory.`,
      );
      return;
    }
    if (enumeration.kind === 'error') {
      pushError(
        `Nested instructions in ${relative || '.'}: directory could not be read (${enumeration.message}).`,
      );
      return;
    }
    const entries = enumeration.entries;
    if (enumeration.truncated) {
      pushError(
        `Nested instruction discovery exceeded the ${MAX_NESTED_ENTRIES} entry budget; remaining entries were ignored.`,
      );
      stopped = true;
      return;
    }
    seenEntries += entries.length;
    entries.sort((a, b) => a.name.localeCompare(b.name));

    // Root files belong to the root loader; only non-root directories get
    // a scoped nested entry here.
    if (relative !== '') {
      for (const name of INSTRUCTION_FILES) {
        const entry = entries.find((candidate) => candidate.name === name);
        if (!entry || entry.isSymbolicLink() || !entry.isFile()) continue;
        const remaining = MAX_NESTED_TOTAL_BYTES - usedBytes;
        if (remaining <= 0) {
          pushError(
            `${relative}/${name}: nested instructions reached the ${MAX_NESTED_TOTAL_BYTES} byte total budget; later nested files were ignored.`,
          );
          stopped = true;
          break;
        }
        // Recheck containment against the workspace root immediately
        // before reading: a parent swapped for a symlink after listing
        // resolves away from the expected directory and is rejected.
        const expectedDir =
          realWorkspace === null ? null : path.join(realWorkspace, ...relative.split('/'));
        const expectedPath = expectedDir === null ? undefined : path.join(expectedDir, name);
        let contained = false;
        if (expectedDir !== null && expectedPath !== undefined) {
          try {
            contained =
              fs.realpathSync(dirAbs) === expectedDir &&
              fs.realpathSync(path.join(dirAbs, name)) === expectedPath;
          } catch {
            contained = false;
          }
        }
        if (!contained) {
          pushError(`${relative}/${name}: nested instruction file resolves outside the workspace.`);
          continue;
        }
        const cap = Math.min(MAX_NESTED_FILE_BYTES, remaining);
        const read = readBoundedHeadFile(path.join(dirAbs, name), cap, {
          expectedPath,
        });
        if (read.kind === 'missing') continue;
        if (read.kind === 'outside') {
          pushError(`${relative}/${name}: nested instruction file resolves outside the workspace.`);
          continue;
        }
        if (read.kind === 'unverified') {
          pushError(
            `${relative}/${name}: nested instruction file requires readable /proc/self/fd to verify the opened file.`,
          );
          continue;
        }
        if (read.kind !== 'ok') {
          pushError(
            `${relative}/${name}: nested instruction file could not be read safely (${read.kind === 'error' ? read.message : 'not a regular file'}).`,
          );
          continue;
        }
        const content = read.text.trim();
        if (!content) {
          // A total-budget cut can leave only whitespace or an incomplete
          // character: that is the budget crossing, not a skippable empty
          // file, so later nested files must not load either.
          if (read.truncated && remaining < MAX_NESTED_FILE_BYTES) {
            pushError(
              `${relative}/${name}: nested instructions reached the ${MAX_NESTED_TOTAL_BYTES} byte total budget; later nested files were ignored.`,
            );
            stopped = true;
            break;
          }
          continue;
        }
        // The cap diagnostic fires only for a further non-empty
        // candidate, never at exactly the cap or for a skipped empty file.
        if (nested.length >= MAX_NESTED_FILES) {
          pushError(`More than ${MAX_NESTED_FILES} nested instruction files; ignoring the rest.`);
          stopped = true;
          break;
        }
        const crossesTotal = read.byteLength >= remaining && read.truncated;
        nested.push({ directory: relative, file: name, content, truncated: read.truncated });
        usedBytes += read.byteLength;
        if (crossesTotal) {
          pushError(
            `${relative}/${name}: nested instructions reached the ${MAX_NESTED_TOTAL_BYTES} byte total budget; the file was truncated and later nested files were ignored.`,
          );
          stopped = true;
        }
        break;
      }
      if (stopped) return;
    }

    for (const entry of entries) {
      if (stopped) return;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (SKIPPED_INSTRUCTION_DIRS.has(entry.name)) continue;
      if (depth >= MAX_NESTED_DEPTH) {
        if (!depthLimitReported) {
          depthLimitReported = true;
          pushError(
            `Nested instruction discovery exceeded the ${MAX_NESTED_DEPTH} depth budget; deeper directories were ignored.`,
          );
        }
        continue;
      }
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      visit(path.join(dirAbs, entry.name), childRelative, depth + 1);
    }
  };

  visit(path.resolve(workspace), '', 0);
  return { nested, errors };
}
