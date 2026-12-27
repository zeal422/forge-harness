import fs from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';
import { z } from 'zod';
import { isPathInsideOrEqual, relativeToWorkspace, resolveInsideWorkspace } from '../workspace';
import { truncate } from '../utils';
import {
  ToolInputError,
  text,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from './types';

const IGNORED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  '.next',
  '.cache',
  '.turbo',
  'dist',
  'build',
  'coverage',
  'playwright-report',
  'test-results',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.pdf',
  '.zip',
  '.gz',
  '.tgz',
  '.tar',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp3',
  '.mp4',
  '.wav',
  '.ogg',
  '.webm',
  '.wasm',
  '.node',
]);

const globSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().optional(),
  limit: z.number().int().min(1).max(1000).optional(),
});

const grepSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().optional(),
  glob: z.string().optional(),
  caseInsensitive: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(500).optional(),
});

/** Returns true when the walk budget stopped the scan before the tree ended. */
function listFilesRecursive(root: string, dir: string, files: string[], budget = 5000): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (files.length >= budget) return true;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORIES.has(entry.name)) continue;
      if (listFilesRecursive(root, full, files, budget)) return true;
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return false;
}

function looksBinary(filePath: string, content: string): boolean {
  if (BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return true;
  return content.slice(0, 8000).includes('\0');
}

/**
 * True when an absolute path stays inside the workspace. Glob patterns are
 * resolved against the base directory, so a pattern like `../foo/**` can
 * otherwise address paths outside the sandbox.
 */
function isInsideWorkspace(workspace: string, absolute: string): boolean {
  const relative = path.relative(path.resolve(workspace), path.resolve(absolute));
  // Only a `..` segment escapes: a filename like `..notes.txt` is inside.
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function realWorkspaceRoot(workspace: string): string {
  // Callers resolve the base through resolveInsideWorkspace first, which
  // rejects a symlinked root, so the root here is a real directory or
  // missing (lexical fallback; base existence is checked first).
  try {
    return fs.realpathSync(path.resolve(workspace));
  } catch {
    return path.resolve(workspace);
  }
}

/**
 * Effective containment: the path's real location, symlinks resolved, must
 * sit under the workspace's real root. A lexical path inside the workspace
 * can still point outside through a symlinked component named by the
 * pattern itself, which no lexical filter or final-component check sees.
 */
function isEffectivelyInsideWorkspace(workspaceReal: string, absolute: string): boolean {
  try {
    const real = fs.realpathSync(absolute);
    return isPathInsideOrEqual(workspaceReal, real);
  } catch {
    return false;
  }
}

function assertBaseEffectivelyInside(workspace: string, base: string): void {
  if (!fs.existsSync(base)) return;
  const workspaceReal = realWorkspaceRoot(workspace);
  if (!isEffectivelyInsideWorkspace(workspaceReal, base)) {
    throw new ToolInputError('Path resolves outside the session workspace through a symlink.');
  }
}

/**
 * Reads through an opened descriptor so containment is bound to the object
 * actually read for every source (walk, glob, single file): a non-blocking
 * open cannot hang on a swapped-in FIFO, fstat decides type and size
 * before reading, and the descriptor is bound to the pre-open stat of the
 * resolved path (an inode swap between stat and open mismatches). When
 * procfs is readable (Linux), the fd link must also sit under the real
 * workspace root. When it is not (macOS/Windows), identity alone is not
 * treated as containment proof: the resolved target itself must sit
 * inside the workspace and still resolve to that same target after the
 * open, so substituted paths are rejected there too.
 */
function readContainedFile(workspaceReal: string, file: string): string | null {
  let resolved: string;
  let pathStat: fs.Stats;
  try {
    resolved = fs.realpathSync(file);
    if (!isPathInsideOrEqual(workspaceReal, resolved)) {
      return null;
    }
    pathStat = fs.statSync(resolved);
  } catch {
    return null;
  }
  let fd: number;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 2_000_000) return null;
    if (stat.dev !== pathStat.dev || stat.ino !== pathStat.ino) return null;
    try {
      const link = fs.readlinkSync(`/proc/self/fd/${fd}`).replace(/ \(deleted\)$/, '');
      const real = link.startsWith('/') ? link : path.resolve(path.dirname(file), link);
      if (!isPathInsideOrEqual(workspaceReal, real)) return null;
    } catch {
      // No readable procfs entry: independently re-establish containment
      // by requiring the path to still resolve to the statted target.
      let resolvedAgain: string;
      try {
        resolvedAgain = fs.realpathSync(file);
      } catch {
        return null;
      }
      if (resolvedAgain !== resolved) return null;
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString('utf8');
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export const globTool: ToolDefinition = {
  name: 'glob',
  label: 'Glob files',
  description:
    'Find files by glob pattern (for example "src/**/*.ts"). Paths are returned relative to the workspace root.',
  risk: 'read',
  parameters: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'Glob pattern, relative to the workspace or to "path".',
      },
      path: { type: 'string', description: 'Base directory. Defaults to the workspace root.' },
      limit: { type: 'number', description: 'Maximum matches (default 200).' },
    },
    required: ['pattern'],
  },
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    const parsed = globSchema.safeParse(args);
    if (!parsed.success) {
      throw new ToolInputError(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    const base = resolveInsideWorkspace(ctx.workspace, parsed.data.path ?? '.');
    assertBaseEffectivelyInside(ctx.workspace, base);
    if (!fs.existsSync(base)) {
      throw new ToolInputError(
        `Path "${parsed.data.path ?? '.'}" does not exist in the workspace.`,
      );
    }
    if (!fs.statSync(base).isDirectory()) {
      throw new ToolInputError(`Path "${parsed.data.path ?? '.'}" is not a directory.`);
    }
    const limit = parsed.data.limit ?? 200;
    let matches: string[];
    try {
      matches = await fg(parsed.data.pattern, {
        cwd: base,
        dot: true,
        markDirectories: true,
        onlyFiles: false,
        absolute: false,
        // Never descend into symlinked directories: their targets can
        // live outside the workspace where the lexical filter below
        // cannot see them escape.
        followSymbolicLinks: false,
        ignore: ['**/node_modules/**', '**/.git/**', '**/.next/**'],
      });
    } catch (error) {
      throw new ToolInputError(`Invalid glob pattern: ${(error as Error).message}`);
    }
    ctx.assertWorkspace?.();
    // Drop anything the pattern addressed or resolved outside the
    // workspace, including entry through a symlinked pattern component.
    // Broken symlinks get their own count: they resolve nowhere, so
    // calling them outside matches would mislabel an in-workspace name.
    const workspaceReal = realWorkspaceRoot(ctx.workspace);
    let outsideHidden = 0;
    let brokenHidden = 0;
    const inside = matches.filter((match) => {
      const absolute = path.resolve(base, match);
      if (!isInsideWorkspace(ctx.workspace, absolute)) {
        outsideHidden += 1;
        return false;
      }
      if (isEffectivelyInsideWorkspace(workspaceReal, absolute)) return true;
      let broken = false;
      try {
        if (fs.lstatSync(absolute).isSymbolicLink()) {
          broken = true;
          fs.realpathSync(absolute);
          broken = false;
        }
      } catch {
        // lstat or realpath failed: a symlink whose realpath fails is the
        // broken case above; anything else stays in the outside count.
      }
      if (broken) brokenHidden += 1;
      else outsideHidden += 1;
      return false;
    });
    const filteredOut = matches.length - inside.length;
    const normalized = inside
      .slice(0, limit)
      .sort()
      .map((match) => relativeToWorkspace(ctx.workspace, path.join(base, match)));
    const truncated = inside.length > limit;
    const body = normalized.join('\n') || '(no matches)';
    const notes = [
      truncated ? `[showing ${limit} of ${inside.length} matches]` : '',
      outsideHidden > 0
        ? `[${outsideHidden} match${outsideHidden === 1 ? '' : 'es'} outside the workspace hidden]`
        : '',
      brokenHidden > 0
        ? `[${brokenHidden} broken symlink match${brokenHidden === 1 ? '' : 'es'} hidden]`
        : '',
    ].filter(Boolean);
    return text(truncate(`${body}${notes.length > 0 ? `\n${notes.join('\n')}` : ''}`, 20_000), {
      pattern: parsed.data.pattern,
      matches: normalized,
      truncated,
      total: inside.length,
      filteredOut: filteredOut || undefined,
    });
  },
};

export const grepTool: ToolDefinition = {
  name: 'grep',
  label: 'Grep',
  description:
    'Search file contents with a regular expression. Returns path:line:text matches. node_modules, .git and build output are skipped.',
  risk: 'read',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for.' },
      path: {
        type: 'string',
        description: 'Directory or file to search. Defaults to the workspace root.',
      },
      glob: { type: 'string', description: 'Optional glob filter for files, e.g. "**/*.ts".' },
      caseInsensitive: { type: 'boolean', description: 'Ignore case. Default false.' },
      maxResults: { type: 'number', description: 'Maximum matches (default 100).' },
    },
    required: ['pattern'],
  },
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    const parsed = grepSchema.safeParse(args);
    if (!parsed.success) {
      throw new ToolInputError(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    const base = resolveInsideWorkspace(ctx.workspace, parsed.data.path ?? '.');
    assertBaseEffectivelyInside(ctx.workspace, base);
    const workspaceReal = realWorkspaceRoot(ctx.workspace);
    const flags = parsed.data.caseInsensitive ? 'i' : '';
    let regex: RegExp;
    try {
      regex = new RegExp(parsed.data.pattern, flags);
    } catch (error) {
      throw new ToolInputError(`Invalid regular expression: ${(error as Error).message}`);
    }

    let files: string[] = [];
    let walkTruncated = false;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(base);
    } catch {
      throw new ToolInputError(
        `Path "${parsed.data.path ?? '.'}" does not exist in the workspace.`,
      );
    }
    if (stat.isFile()) {
      files = [base];
    } else if (parsed.data.glob) {
      let globMatches: string[];
      try {
        globMatches = await fg(parsed.data.glob, {
          cwd: base,
          dot: true,
          onlyFiles: true,
          absolute: true,
          // As in the glob tool: do not descend symlinked directories.
          followSymbolicLinks: false,
          ignore: ['**/node_modules/**', '**/.git/**', '**/.next/**'],
        });
      } catch (error) {
        throw new ToolInputError(`Invalid glob filter: ${(error as Error).message}`);
      }
      // Outside the glob catch: identity errors propagate unchanged.
      ctx.assertWorkspace?.();
      // A glob with `..` segments or a symlinked component would
      // otherwise read files outside the workspace; silently dropping
      // them keeps the sandbox intact. A symlinked file is dropped too.
      files = globMatches.filter((file) => {
        if (!isInsideWorkspace(ctx.workspace, file)) return false;
        if (!isEffectivelyInsideWorkspace(workspaceReal, file)) return false;
        try {
          return !fs.lstatSync(file).isSymbolicLink();
        } catch {
          return false;
        }
      });
    } else {
      walkTruncated = listFilesRecursive(base, base, files);
    }

    const maxResults = parsed.data.maxResults ?? 100;
    const matches: Array<{ path: string; line: number; text: string }> = [];
    let filesScanned = 0;
    let truncated = false;

    outer: for (const file of files) {
      // Re-prove effective containment at read time for every source
      // (walk, glob, single file), then read through the opened
      // descriptor so the proof binds to the object actually read.
      if (!isEffectivelyInsideWorkspace(workspaceReal, file)) continue;
      const content = readContainedFile(workspaceReal, file);
      if (content === null) continue;
      if (looksBinary(file, content)) continue;
      filesScanned += 1;
      const lines = content.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] as string;
        if (!regex.test(line)) continue;
        matches.push({
          path: relativeToWorkspace(ctx.workspace, file),
          line: index + 1,
          text: line.trim().slice(0, 300),
        });
        if (matches.length >= maxResults) {
          truncated = true;
          break outer;
        }
      }
    }

    const body = matches.map((match) => `${match.path}:${match.line}: ${match.text}`).join('\n');
    const header = `${matches.length} match${matches.length === 1 ? '' : 'es'} across ${filesScanned} file${filesScanned === 1 ? '' : 's'}${truncated ? ' (truncated)' : ''}${walkTruncated ? ' (walk stopped at 5,000 files)' : ''}`;
    return text(truncate(`${header}\n${body || '(no matches)'}`, 24_000), {
      pattern: parsed.data.pattern,
      matches,
      filesScanned,
      truncated,
      walkTruncated,
    });
  },
};
