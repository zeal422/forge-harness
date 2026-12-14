import fs from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';
import { z } from 'zod';
import { relativeToWorkspace, resolveInsideWorkspace } from '../workspace';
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
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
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
    const limit = parsed.data.limit ?? 200;
    let matches: string[];
    try {
      matches = await fg(parsed.data.pattern, {
        cwd: base,
        dot: true,
        markDirectories: true,
        onlyFiles: false,
        absolute: false,
        ignore: ['**/node_modules/**', '**/.git/**', '**/.next/**'],
      });
    } catch (error) {
      throw new ToolInputError(`Invalid glob pattern: ${(error as Error).message}`);
    }
    // Drop anything the pattern addressed outside the workspace.
    const inside = matches.filter((match) =>
      isInsideWorkspace(ctx.workspace, path.resolve(base, match)),
    );
    const filteredOut = matches.length - inside.length;
    const normalized = inside
      .slice(0, limit)
      .sort()
      .map((match) => relativeToWorkspace(ctx.workspace, path.join(base, match)));
    const truncated = inside.length > limit;
    const body = normalized.join('\n') || '(no matches)';
    const notes = [
      truncated ? `[showing ${limit} of ${inside.length} matches]` : '',
      filteredOut > 0
        ? `[${filteredOut} match${filteredOut === 1 ? '' : 'es'} outside the workspace hidden]`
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
    const flags = parsed.data.caseInsensitive ? 'i' : '';
    let regex: RegExp;
    try {
      regex = new RegExp(parsed.data.pattern, flags);
    } catch (error) {
      throw new ToolInputError(`Invalid regular expression: ${(error as Error).message}`);
    }

    let files: string[] = [];
    let walkTruncated = false;
    const stat = fs.statSync(base);
    if (stat.isFile()) {
      files = [base];
    } else if (parsed.data.glob) {
      try {
        const matches = await fg(parsed.data.glob, {
          cwd: base,
          dot: true,
          onlyFiles: true,
          absolute: true,
          ignore: ['**/node_modules/**', '**/.git/**', '**/.next/**'],
        });
        // A glob with `..` segments would otherwise read files outside the
        // workspace; silently dropping them keeps the sandbox intact.
        files = matches.filter((file) => isInsideWorkspace(ctx.workspace, file));
      } catch (error) {
        throw new ToolInputError(`Invalid glob filter: ${(error as Error).message}`);
      }
    } else {
      walkTruncated = listFilesRecursive(base, base, files);
    }

    const maxResults = parsed.data.maxResults ?? 100;
    const matches: Array<{ path: string; line: number; text: string }> = [];
    let filesScanned = 0;
    let truncated = false;

    outer: for (const file of files) {
      let content: string;
      try {
        const fileStat = fs.statSync(file);
        if (fileStat.size > 2_000_000) continue;
        content = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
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
