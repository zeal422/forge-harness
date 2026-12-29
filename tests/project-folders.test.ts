import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalizeProjectFolder,
  defaultProjectName,
  listProjectDirectories,
} from '@/lib/project-folders';

let dir: string;
let root: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-folders-'));
  root = fs.realpathSync(dir);
  fs.mkdirSync(path.join(root, 'child-a'));
  fs.mkdirSync(path.join(root, 'child-b'));
  fs.writeFileSync(path.join(root, 'file.txt'), 'content');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('canonicalizeProjectFolder', () => {
  it('returns the canonical real path', () => {
    expect(canonicalizeProjectFolder(root)).toBe(root);
    expect(canonicalizeProjectFolder(`${root}/`)).toBe(root);
    expect(canonicalizeProjectFolder(`${root}/./child-a/../child-b`)).toBe(
      path.join(root, 'child-b'),
    );
  });

  it('resolves a symlinked folder to its real target', () => {
    const link = path.join(dir, 'link');
    fs.symlinkSync(root, link);
    expect(canonicalizeProjectFolder(link)).toBe(root);
  });

  it('preserves trailing whitespace in distinct folder names', () => {
    const plain = path.join(root, 'trail');
    const spaced = path.join(root, 'trail ');
    fs.mkdirSync(plain);
    fs.mkdirSync(spaced);
    expect(canonicalizeProjectFolder(spaced)).toBe(fs.realpathSync(spaced));
    expect(canonicalizeProjectFolder(plain)).toBe(fs.realpathSync(plain));
    expect(canonicalizeProjectFolder(spaced)).not.toBe(canonicalizeProjectFolder(plain));
  });

  it('rejects hostile and invalid inputs', () => {
    expect(() => canonicalizeProjectFolder('')).toThrow(/required/);
    expect(() => canonicalizeProjectFolder('relative/path')).toThrow(/absolute/);
    expect(() => canonicalizeProjectFolder(`${root}\0hidden`)).toThrow(/not valid/);
    expect(() => canonicalizeProjectFolder(path.join(root, 'missing'))).toThrow(/does not exist/);
    expect(() => canonicalizeProjectFolder(path.join(root, 'file.txt'))).toThrow(/not a directory/);
  });
});

describe('listProjectDirectories', () => {
  it('lists subdirectories only, with parent and canonical path', () => {
    const listing = listProjectDirectories(root);
    expect(listing.path).toBe(root);
    expect(listing.parent).toBe(path.dirname(root));
    expect(listing.entries.map((entry) => entry.name)).toEqual(['child-a', 'child-b']);
    expect(listing.entries[0]!.path).toBe(path.join(root, 'child-a'));
  });

  it('excludes symlinked directories so targets are never exposed', () => {
    fs.mkdirSync(path.join(root, 'real-target'));
    fs.symlinkSync(path.join(root, 'real-target'), path.join(root, 'linked'), 'dir');
    const listing = listProjectDirectories(root);
    expect(listing.entries.map((entry) => entry.name)).not.toContain('linked');
  });

  it('rejects relative, missing, and file paths', () => {
    expect(() => listProjectDirectories('relative')).toThrow(/absolute/);
    expect(() => listProjectDirectories(path.join(root, 'missing'))).toThrow(/does not exist/);
    expect(() => listProjectDirectories(path.join(root, 'file.txt'))).toThrow(/not a directory/);
  });

  it('distinguishes folders whose names differ only by trailing whitespace', () => {
    const plain = path.join(root, 'only');
    const spaced = path.join(root, 'only ');
    fs.mkdirSync(spaced);
    const spacedListing = listProjectDirectories(spaced);
    expect(spacedListing.path).toBe(fs.realpathSync(spaced));
    expect(spacedListing.entries).toEqual([]);
    expect(() => listProjectDirectories(plain)).toThrow(/does not exist/);

    fs.mkdirSync(plain);
    expect(listProjectDirectories(plain).path).toBe(fs.realpathSync(plain));
    expect(listProjectDirectories(spaced).path).toBe(fs.realpathSync(spaced));
  });

  it('defaults to the home directory when no path is given', () => {
    expect(listProjectDirectories().path).toBe(fs.realpathSync(os.homedir()));
    expect(listProjectDirectories('  ').path).toBe(fs.realpathSync(os.homedir()));
  });
});

describe('defaultProjectName', () => {
  it('uses the folder basename and a safe name for root', () => {
    expect(defaultProjectName(path.join(root, 'child-a'))).toBe('child-a');
    expect(defaultProjectName(path.sep)).toBe('root');
  });
});

describe('listProjectDirectories at the filesystem root', () => {
  it('reports no parent for the root directory', () => {
    const listing = listProjectDirectories('/');
    expect(listing.path).toBe('/');
    expect(listing.parent).toBeNull();
    expect(Array.isArray(listing.entries)).toBe(true);
  });
});
