/**
 * Descriptor-pinned supporting-file traversal for runtime skills.
 * Directory iteration reads from opened descriptors through
 * /proc/self/fd, children are opened through the pinned parent with
 * no-follow semantics, and retention stays bounded to the sorted top
 * MAX_SUPPORTING_FILES paths while entry budgets stop huge walks.
 */
import fs from 'node:fs';
import path from 'node:path';

export const MAX_SUPPORTING_FILES = 10;
/** Total entries the supporting-file walk visits per skill before stopping. */
export const MAX_SKILL_WALK_ENTRIES = 500;
/** Entries visited in any single directory before the walk stops. */
export const MAX_SKILL_WALK_PER_DIR = 100;
export const MAX_SKILL_WALK_DEPTH = 32;

const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function closeGuarded(fd: number): void {
  // A close failure must not mask the value the read already produced.
  try {
    fs.closeSync(fd);
  } catch {
    // The descriptor is released by the kernel on process exit at worst.
  }
}

/** Real path named by the descriptor itself, or null without readable procfs. */
export function fdLinkPath(fd: number): string | null {
  try {
    // Unmodified: a trailing " (deleted)" marker must survive so exact
    // path equality below rejects links to unlinked inodes, while a
    // literal name ending in " (deleted)" still compares equal.
    return fs.readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return null;
  }
}

export function resolveLink(link: string, baseDir: string): string {
  return link.startsWith('/') ? link : path.resolve(baseDir, link);
}

export interface SupportingWalk {
  files: string[];
  budgetExceeded: boolean;
  /** First verification failure for a nested entry, when one occurred. */
  verifyError: string | null;
  /** The skill directory itself failed verification; skip the skill. */
  fatal: boolean;
}

/**
 * Lists supporting files through pinned directory descriptors. Children
 * are opened through the parent descriptor's /proc/self/fd path with
 * O_NOFOLLOW, verified by dev/ino identity against a fresh lstat through
 * that same pinned parent, and confirmed by the child descriptor's own
 * link. Retention is bounded to the sorted top MAX_SUPPORTING_FILES at
 * all times, and the walk stops with `budgetExceeded` once the entry
 * budgets are exhausted instead of materializing a huge tree.
 */
export function listSupportingFiles(
  skillDirAbs: string,
  realSkillDir: string,
  dirStat: fs.Stats,
): SupportingWalk {
  const retained: string[] = [];
  let visited = 0;
  let budgetExceeded = false;
  let verifyError: string | null = null;
  const noteVerifyError = (message: string): void => {
    if (verifyError === null) verifyError = message;
  };
  const retain = (rel: string): void => {
    if (retained.length < MAX_SUPPORTING_FILES) {
      retained.push(rel);
      retained.sort();
    } else if (rel < retained[retained.length - 1]!) {
      retained[retained.length - 1] = rel;
      retained.sort();
    }
  };

  let rootFd: number;
  try {
    rootFd = fs.openSync(
      /*turbopackIgnore: true*/ skillDirAbs,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NONBLOCK | NO_FOLLOW,
    );
  } catch {
    return {
      files: [],
      budgetExceeded: false,
      verifyError: 'skill directory could not be opened safely.',
      fatal: true,
    };
  }
  try {
    const rootStat = fs.fstatSync(rootFd);
    const rootLink = fdLinkPath(rootFd);
    if (!rootStat.isDirectory() || rootStat.dev !== dirStat.dev || rootStat.ino !== dirStat.ino) {
      return {
        files: [],
        budgetExceeded: false,
        verifyError: 'skill directory changed on disk during load.',
        fatal: true,
      };
    }
    if (rootLink === null) {
      // No readable procfs (macOS/Windows): descriptor-pinned traversal
      // cannot be proven, so the walk fails closed like the reader.
      // Path-only re-resolution is not descriptor-bound proof.
      return {
        files: [],
        budgetExceeded: false,
        verifyError: 'supporting file traversal requires readable /proc/self/fd.',
        fatal: true,
      };
    }
    if (resolveLink(rootLink, realSkillDir) !== realSkillDir) {
      return {
        files: [],
        budgetExceeded: false,
        verifyError: 'skill directory resolves outside the workspace.',
        fatal: true,
      };
    }

    const verifyFile = (parentFd: number, name: string, realDir: string): boolean => {
      const procPath = `/proc/self/fd/${parentFd}/${name}`;
      let expected: fs.Stats;
      let fd: number;
      try {
        expected = fs.lstatSync(procPath);
        if (expected.isSymbolicLink() || !expected.isFile()) return false;
        fd = fs.openSync(
          /*turbopackIgnore: true*/ procPath,
          fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NO_FOLLOW,
        );
      } catch {
        return false;
      }
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino) return false;
        const link = fdLinkPath(fd);
        return link !== null && resolveLink(link, realDir) === path.join(realDir, name);
      } catch {
        return false;
      } finally {
        closeGuarded(fd);
      }
    };

    const walk = (dirFd: number, realDir: string, relDir: string, depth: number): void => {
      if (budgetExceeded || depth > MAX_SKILL_WALK_DEPTH) return;
      let dir: fs.Dir;
      try {
        dir = fs.opendirSync(`/proc/self/fd/${dirFd}`);
      } catch {
        noteVerifyError(`${relDir || '.'}: supporting directory could not be opened safely.`);
        return;
      }
      try {
        let perDir = 0;
        for (;;) {
          let entry: fs.Dirent | null;
          try {
            entry = dir.readSync();
          } catch {
            noteVerifyError(`${relDir || '.'}: supporting directory could not be read safely.`);
            return;
          }
          if (!entry) return;
          perDir += 1;
          visited += 1;
          if (perDir > MAX_SKILL_WALK_PER_DIR || visited > MAX_SKILL_WALK_ENTRIES) {
            budgetExceeded = true;
            return;
          }
          const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
          // Symlinks and non-regular files are never followed or listed.
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) {
            const procPath = `/proc/self/fd/${dirFd}/${entry.name}`;
            let childStat: fs.Stats;
            try {
              childStat = fs.lstatSync(procPath);
            } catch {
              noteVerifyError(`${rel}: supporting directory could not be verified.`);
              continue;
            }
            if (childStat.isSymbolicLink() || !childStat.isDirectory()) {
              noteVerifyError(`${rel}: supporting directory could not be verified.`);
              continue;
            }
            let childFd: number;
            try {
              childFd = fs.openSync(
                /*turbopackIgnore: true*/ procPath,
                fs.constants.O_RDONLY |
                  fs.constants.O_DIRECTORY |
                  fs.constants.O_NONBLOCK |
                  NO_FOLLOW,
              );
            } catch {
              noteVerifyError(`${rel}: supporting directory could not be opened safely.`);
              continue;
            }
            try {
              const childFdStat = fs.fstatSync(childFd);
              const expectedReal = path.join(realDir, entry.name);
              const link = fdLinkPath(childFd);
              if (
                !childFdStat.isDirectory() ||
                childFdStat.dev !== childStat.dev ||
                childFdStat.ino !== childStat.ino ||
                link === null ||
                resolveLink(link, realDir) !== expectedReal
              ) {
                noteVerifyError(
                  `${rel}: supporting directory resolves outside the skill directory.`,
                );
              } else {
                walk(childFd, expectedReal, rel, depth + 1);
              }
            } catch {
              noteVerifyError(`${rel}: supporting directory could not be verified.`);
            } finally {
              closeGuarded(childFd);
            }
          } else if (entry.isFile() && rel !== 'SKILL.md') {
            if (verifyFile(dirFd, entry.name, realDir)) {
              retain(rel);
            } else {
              noteVerifyError(`${rel}: supporting file could not be verified.`);
            }
          }
        }
      } finally {
        try {
          dir.closeSync();
        } catch {
          // Same close-guard rule as file descriptors: never mask results.
        }
      }
    };

    walk(rootFd, realSkillDir, '', 0);
    return { files: retained, budgetExceeded, verifyError, fatal: false };
  } catch {
    return {
      files: [],
      budgetExceeded: false,
      verifyError: 'skill directory could not be verified.',
      fatal: true,
    };
  } finally {
    closeGuarded(rootFd);
  }
}
