import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceError } from './workspace';

/**
 * Server-side project folder validation and browsing. Only canonical real
 * directory paths are ever stored, so later containment proofs anchor to a
 * real folder. Browsing lists subdirectory names only; file contents and
 * symlink targets are never exposed here.
 */

const MAX_PATH_LENGTH = 4096;
const MAX_ENTRIES = 500;

export function canonicalizeProjectFolder(input: string): string {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new WorkspaceError('A folder path is required.', 'INVALID_PROJECT_PATH');
  }
  // Trim only to detect empty input: trailing and leading spaces are valid
  // folder name characters and trimming would collapse distinct folders.
  if (input.includes('\0') || input.length > MAX_PATH_LENGTH) {
    throw new WorkspaceError('The folder path is not valid.', 'INVALID_PROJECT_PATH');
  }
  if (!path.isAbsolute(input)) {
    throw new WorkspaceError(
      'The folder path must be absolute. Pick a folder from the browser or paste a full path.',
      'INVALID_PROJECT_PATH',
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(/*turbopackIgnore: true*/ input);
  } catch {
    throw new WorkspaceError(`Folder "${input}" does not exist.`, 'PROJECT_FOLDER_MISSING');
  }
  if (!stat.isDirectory()) {
    throw new WorkspaceError(`"${input}" is not a directory.`, 'INVALID_PROJECT_PATH');
  }
  return fs.realpathSync(/*turbopackIgnore: true*/ input);
}

export interface ProjectFolderEntry {
  name: string;
  path: string;
}

export interface ProjectFolderListing {
  path: string;
  parent: string | null;
  entries: ProjectFolderEntry[];
}

export function listProjectDirectories(input?: string | null): ProjectFolderListing {
  // Keep the original path so trailing-space names stay distinct; only an
  // empty or whitespace-only request falls back to the home directory.
  const requested = input && input.trim() !== '' ? input : os.homedir();
  const current = canonicalizeProjectFolder(requested);
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(/*turbopackIgnore: true*/ current, { withFileTypes: true });
  } catch {
    throw new WorkspaceError(`Folder "${current}" cannot be read.`, 'PROJECT_FOLDER_MISSING');
  }
  const entries = dirents
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, path: path.join(current, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_ENTRIES);
  const parent = path.dirname(current);
  return { path: current, parent: parent === current ? null : parent, entries };
}

export function defaultProjectName(canonicalPath: string): string {
  const base = path.basename(canonicalPath);
  return base === '' || base === path.sep ? 'root' : base;
}
