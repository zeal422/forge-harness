import fs from 'node:fs';
import path from 'node:path';
import { createPatch } from 'diff';
import { z } from 'zod';
import {
  isBinaryFile,
  listWorkspaceEntries,
  relativeToWorkspace,
  resolveInsideWorkspace,
  WorkspaceError,
} from '../workspace';
import { truncate } from '../utils';
import {
  ToolInputError,
  text,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from './types';

const readSchema = z.object({
  path: z.string().min(1),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(10_000).optional(),
});

const writeSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

const editSchema = z.object({
  path: z.string().min(1),
  oldString: z
    .string()
    .min(1, 'oldString must not be empty.')
    .max(1_000_000, 'oldString exceeds the 1M character limit.'),
  newString: z.string().max(1_000_000, 'newString exceeds the 1M character limit.'),
  replaceAll: z.boolean().optional(),
});

const MAX_READ_CHARS = 50_000;
const MAX_WRITE_BYTES = 2_000_000;
const MAX_READ_FILE_BYTES = 5_000_000;
const MAX_EDIT_FILE_BYTES = 2_000_000;

function normalizeFileArgs(args: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...args };
  if (normalized.path === undefined && typeof normalized.file_path === 'string') {
    normalized.path = normalized.file_path;
  }
  if (normalized.oldString === undefined && typeof normalized.old_string === 'string') {
    normalized.oldString = normalized.old_string;
  }
  if (normalized.newString === undefined && typeof normalized.new_string === 'string') {
    normalized.newString = normalized.new_string;
  }
  if (normalized.replaceAll === undefined && normalized.replace_all !== undefined) {
    normalized.replaceAll = normalized.replace_all;
  }
  return normalized;
}

function assertTextFile(target: string, maxBytes: number): void {
  const stat = fs.statSync(target);
  if (!stat.isFile()) {
    throw new ToolInputError(`"${target}" is not a regular file.`);
  }
  if (stat.size > maxBytes) {
    throw new ToolInputError(
      `"${target}" is ${stat.size} bytes, above the ${maxBytes / 1_000_000} MB limit for this tool. Use a narrower range or a shell command for larger files.`,
    );
  }
  if (isBinaryFile(target)) {
    throw new ToolInputError(
      'This looks like a binary file. The read_file tool only supports text files.',
    );
  }
}

export function createDiff(
  filePath: string,
  oldContent: string,
  newContent: string,
  context = 3,
): string {
  const patch = createPatch(filePath, oldContent, newContent, '', '', { context });
  return truncate(patch, 30_000);
}

export const readFileTool: ToolDefinition = {
  name: 'read_file',
  label: 'Read file',
  description:
    'Read a text file from the workspace with line numbers. Supports offset and limit for large files. Returns an error for binary files.',
  risk: 'read',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the workspace root.' },
      offset: { type: 'number', description: '1-based first line to read.' },
      limit: { type: 'number', description: 'Maximum number of lines to read (default 2000).' },
    },
    required: ['path'],
  },
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    const parsed = readSchema.safeParse(normalizeFileArgs(args));
    if (!parsed.success) {
      throw new ToolInputError(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    const target = resolveInsideWorkspace(ctx.workspace, parsed.data.path);
    if (!fs.existsSync(target)) {
      throw new ToolInputError(`File not found: ${parsed.data.path}`);
    }
    assertTextFile(target, MAX_READ_FILE_BYTES);

    const raw = await fs.promises.readFile(target, 'utf8');
    // The read awaited: a swap during it must not return replacement content.
    ctx.assertWorkspace?.();
    const lines = raw.split('\n');
    if (raw.endsWith('\n')) lines.pop();
    const offset = parsed.data.offset ?? 1;
    const limit = parsed.data.limit ?? 2000;
    if (offset > lines.length) {
      throw new ToolInputError(
        `Offset ${offset} is beyond the end of the file (${lines.length} lines).`,
      );
    }
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const width = String(offset + slice.length - 1).length;
    let body = '';
    let truncated = false;
    slice.forEach((line, index) => {
      const numbered = `${String(offset + index).padStart(width, ' ')}\t${line}\n`;
      if (body.length + numbered.length > MAX_READ_CHARS) {
        truncated = true;
        return;
      }
      body += numbered;
    });
    const endLine = offset + slice.length - 1;
    const header = `File: ${parsed.data.path} (lines ${offset}-${endLine} of ${lines.length})`;
    const footer = truncated
      ? `\n[output truncated at ${MAX_READ_CHARS} characters; narrow the range with offset/limit]`
      : '';
    return text(`${header}\n${body}${footer}`, {
      path: parsed.data.path,
      totalLines: lines.length,
      startLine: offset,
      endLine,
      truncated,
      content: body,
    });
  },
};

export const writeFileTool: ToolDefinition = {
  name: 'write_file',
  label: 'Write file',
  description:
    'Create or overwrite a file in the workspace. Parent directories are created automatically. Prefer edit_file for small changes to existing files.',
  risk: 'write',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the workspace root.' },
      content: { type: 'string', description: 'Complete file content.' },
    },
    required: ['path', 'content'],
  },
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    const parsed = writeSchema.safeParse(normalizeFileArgs(args));
    if (!parsed.success) {
      throw new ToolInputError(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    if (Buffer.byteLength(parsed.data.content, 'utf8') > MAX_WRITE_BYTES) {
      throw new ToolInputError('File content exceeds the 2 MB limit.');
    }
    const target = resolveInsideWorkspace(ctx.workspace, parsed.data.path);
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      throw new ToolInputError(
        `"${parsed.data.path}" is a directory. Use a file path, e.g. ${parsed.data.path}/README.md.`,
      );
    }
    const existed = fs.existsSync(target);
    const previousSize = existed ? fs.statSync(target).size : 0;
    // A huge existing file must not be loaded just to compute a diff; the
    // overwrite itself is still allowed and simply reports no diff.
    const previous =
      existed && previousSize <= MAX_WRITE_BYTES ? await fs.promises.readFile(target, 'utf8') : '';
    // The read above awaited: recheck identity before creating anything.
    ctx.assertWorkspace?.();
    const previousSkipped = existed && previousSize > MAX_WRITE_BYTES;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, parsed.data.content, 'utf8');
    const relative = relativeToWorkspace(ctx.workspace, target);
    const diff =
      previousSkipped || previous === parsed.data.content
        ? ''
        : createDiff(relative, previous, parsed.data.content);
    const lineCount = parsed.data.content === '' ? 0 : parsed.data.content.split('\n').length;
    return text(
      `${existed ? 'Overwrote' : 'Created'} ${relative} (${lineCount} lines, ${Buffer.byteLength(parsed.data.content, 'utf8')} bytes).`,
      { path: relative, created: !existed, lineCount, diff: diff || undefined },
    );
  },
};

export const editFileTool: ToolDefinition = {
  name: 'edit_file',
  label: 'Edit file',
  description:
    'Apply an exact string replacement to an existing file. oldString must match exactly once unless replaceAll is true. Returns a unified diff.',
  risk: 'write',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the workspace root.' },
      oldString: { type: 'string', description: 'Exact text to replace, including whitespace.' },
      newString: { type: 'string', description: 'Replacement text.' },
      replaceAll: {
        type: 'boolean',
        description: 'Replace every occurrence instead of requiring a unique match.',
      },
    },
    required: ['path', 'oldString', 'newString'],
  },
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    const parsed = editSchema.safeParse(normalizeFileArgs(args));
    if (!parsed.success) {
      throw new ToolInputError(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    const { path: inputPath, oldString, newString, replaceAll } = parsed.data;
    if (oldString === newString) {
      throw new ToolInputError('oldString and newString are identical.');
    }
    const target = resolveInsideWorkspace(ctx.workspace, inputPath);
    if (!fs.existsSync(target)) {
      throw new ToolInputError(`File not found: ${inputPath}`);
    }
    assertTextFile(target, MAX_EDIT_FILE_BYTES);

    const content = await fs.promises.readFile(target, 'utf8');
    ctx.assertWorkspace?.();
    const occurrences = content.split(oldString).length - 1;
    if (occurrences === 0) {
      throw new ToolInputError(
        `oldString was not found in ${inputPath}. Check indentation and whitespace; the match is exact.`,
      );
    }
    if (occurrences > 1 && !replaceAll) {
      throw new ToolInputError(
        `oldString matches ${occurrences} times in ${inputPath}. Add more surrounding context to make it unique, or set replaceAll: true.`,
      );
    }

    const next = replaceAll
      ? content.split(oldString).join(newString)
      : content.slice(0, content.indexOf(oldString)) +
        newString +
        content.slice(content.indexOf(oldString) + oldString.length);
    if (Buffer.byteLength(next, 'utf8') > MAX_EDIT_FILE_BYTES) {
      throw new ToolInputError(
        `The edited file would be ${Buffer.byteLength(next, 'utf8')} bytes, above the ${MAX_EDIT_FILE_BYTES / 1_000_000} MB limit.`,
      );
    }
    fs.writeFileSync(target, next, 'utf8');
    const relative = relativeToWorkspace(ctx.workspace, target);
    const diff = createDiff(relative, content, next);
    return text(
      `Edited ${relative}: replaced ${occurrences} occurrence${occurrences === 1 ? '' : 's'}.\n\n${diff.slice(0, 12_000)}`,
      { path: relative, occurrences, diff },
    );
  },
};

export const listDirTool: ToolDefinition = {
  name: 'list_dir',
  label: 'List directory',
  description:
    'List files and directories in the workspace. Noisy folders such as node_modules and .git are hidden by default.',
  risk: 'read',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Directory path relative to the workspace root. Defaults to ".".',
      },
      showNoise: {
        type: 'boolean',
        description: 'Include node_modules, .git and .next directories.',
      },
    },
  },
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    // Match the permission specifier: the file_path alias resolves exactly
    // like normalizeFileArgs does for the other file tools.
    const normalized = normalizeFileArgs(args);
    const inputPath = typeof normalized.path === 'string' ? normalized.path : '.';
    const showNoise = args.showNoise === true;
    try {
      const entries = listWorkspaceEntries(ctx.workspace, inputPath, { skipNoise: !showNoise });
      const body = entries
        .map((entry) =>
          entry.type === 'directory'
            ? `${entry.name}/`
            : `${entry.name}${entry.size !== null ? `  (${entry.size} bytes)` : ''}`,
        )
        .join('\n');
      return text(body || '(empty directory)', {
        path: inputPath,
        entries,
      });
    } catch (error) {
      if (error instanceof WorkspaceError) throw new ToolInputError(error.message);
      throw error;
    }
  },
};
