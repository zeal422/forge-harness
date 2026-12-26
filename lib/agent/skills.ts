/**
 * Runtime workspace skills: `.forge/skills/<skill-id>/SKILL.md` files with
 * YAML frontmatter, loaded once per run and disclosed progressively. The
 * system prompt lists only id, label, and description; the full body loads
 * on demand through the skill tool, so prompt context stays small while a
 * matching task can still pull in detailed instructions and supporting
 * file paths.
 *
 * Every read is descriptor-bound: validation happens against the opened
 * descriptor (dev/ino identity plus the descriptor's own link path), never
 * against a path that a concurrent swap could redirect between check and
 * use. Supporting-file traversal walks pinned directory descriptors
 * through /proc/self/fd and refuses to list anything it cannot verify.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideOrEqual } from '../workspace';
import { parseFrontmatter } from './agents';
import {
  MAX_SKILL_WALK_ENTRIES,
  MAX_SKILL_WALK_PER_DIR,
  closeGuarded,
  errorText,
  fdLinkPath,
  listSupportingFiles,
  resolveLink,
} from './skill-walk';

export {
  MAX_SKILL_WALK_DEPTH,
  MAX_SKILL_WALK_ENTRIES,
  MAX_SKILL_WALK_PER_DIR,
  MAX_SUPPORTING_FILES,
} from './skill-walk';

export interface WorkspaceSkill {
  id: string;
  /** Display label from frontmatter `name`, falling back to the id. */
  name: string;
  description: string;
  /** Instructions body from SKILL.md (after the frontmatter block). */
  instructions: string;
  /** Absolute path of the skill directory. */
  directory: string;
  /** Supporting files inside the skill directory, relative POSIX paths. */
  files: string[];
  /** Absolute path of SKILL.md, for error messages. */
  file: string;
}

export const SKILLS_DIRNAME = '.forge/skills';
export const MAX_SKILLS = 50;
export const MAX_SKILL_BYTES = 32 * 1024;
/** The label lands in every system prompt, so it shares the disclosure cap. */
export const MAX_SKILL_LABEL_CHARS = 100;
export const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;

export interface LoadedSkills {
  skills: WorkspaceSkill[];
  /** Human-readable problems per entry; the run continues with valid skills. */
  errors: string[];
}

type SkillRead = { text: string } | { error: string };

/**
 * Reads SKILL.md through an opened descriptor bound to the pre-open stat:
 * O_NOFOLLOW refuses a final-component symlink swap, the dev/ino match
 * refuses an inode swap, and the descriptor link must name the exact
 * expected file path, which refuses a parent-directory swap. Without
 * readable procfs the read fails closed. Only bytes from that descriptor
 * are ever read.
 */
function readSkillFile(fileAbs: string, realSkillDir: string, expected: fs.Stats): SkillRead {
  let resolved: string;
  try {
    resolved = fs.realpathSync(fileAbs);
  } catch {
    return { error: 'could not be resolved inside the skill directory.' };
  }
  if (!isPathInsideOrEqual(realSkillDir, resolved)) {
    return { error: 'resolves outside the skill directory.' };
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
    if (stat.size > MAX_SKILL_BYTES) {
      return { error: `exceeds the ${MAX_SKILL_BYTES} byte limit.` };
    }
    const link = fdLinkPath(fd);
    if (link === null) {
      // Path-only re-resolution is not descriptor-bound proof: a swap
      // between stat, open, and re-resolution could agree with itself
      // while the descriptor holds outside content. Fail closed.
      return { error: 'requires readable /proc/self/fd to verify the opened file.' };
    }
    if (resolveLink(link, path.dirname(fileAbs)) !== path.join(realSkillDir, 'SKILL.md')) {
      return { error: 'resolves outside the skill directory.' };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= MAX_SKILL_BYTES) {
      const want = Math.min(MAX_SKILL_BYTES + 1 - total, 8192);
      const buffer = Buffer.alloc(want);
      const read = fs.readSync(fd, buffer, 0, want, total);
      if (read === 0) break;
      chunks.push(buffer.subarray(0, read));
      total += read;
    }
    if (total > MAX_SKILL_BYTES) {
      return { error: `exceeds the ${MAX_SKILL_BYTES} byte limit.` };
    }
    return { text: Buffer.concat(chunks).toString('utf8') };
  } catch {
    return { error: 'could not be read.' };
  } finally {
    closeGuarded(fd);
  }
}

/**
 * Loads every `.forge/skills/<id>/SKILL.md` in the workspace. Invalid
 * entries are reported as errors and skipped; a missing directory yields
 * an empty set with no errors, while any other discovery failure (an
 * unreadable `.forge` or skills root, an unresolvable realpath) is
 * reported instead of being silently treated as missing.
 */
export function loadWorkspaceSkills(workspace: string): LoadedSkills {
  const errors: string[] = [];
  // Symlinked path components are rejected before any read: following
  // `.forge` or `.forge/skills` outward would anchor discovery outside
  // the workspace the containment checks below compare against.
  for (const rel of ['.forge', SKILLS_DIRNAME]) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(path.join(workspace, rel));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { skills: [], errors: [] };
      }
      return {
        skills: [],
        errors: [`${rel}: could not be read (${errorText(error)}).`],
      };
    }
    if (stat.isSymbolicLink()) {
      return { skills: [], errors: [`${rel}: symlinked skills directory is rejected.`] };
    }
    if (!stat.isDirectory()) {
      return { skills: [], errors: [`${rel}: skills path is not a directory.`] };
    }
  }
  let realWorkspace: string;
  try {
    realWorkspace = fs.realpathSync(workspace);
  } catch (error) {
    return {
      skills: [],
      errors: [
        `${SKILLS_DIRNAME}: skills directory could not be resolved inside the workspace (${errorText(error)}).`,
      ],
    };
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.join(workspace, SKILLS_DIRNAME));
  } catch (error) {
    return {
      skills: [],
      errors: [
        `${SKILLS_DIRNAME}: skills directory could not be resolved inside the workspace (${errorText(error)}).`,
      ],
    };
  }
  if (!isPathInsideOrEqual(realWorkspace, realRoot)) {
    return {
      skills: [],
      errors: [`${SKILLS_DIRNAME}: skills directory resolves outside the workspace.`],
    };
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(workspace, SKILLS_DIRNAME), { withFileTypes: true });
  } catch (error) {
    return {
      skills: [],
      errors: [`${SKILLS_DIRNAME}: could not be read (${errorText(error)}).`],
    };
  }

  const skills: WorkspaceSkill[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const relDir = `${SKILLS_DIRNAME}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      errors.push(`${relDir}: symlinked skill directory is rejected.`);
      continue;
    }
    if (!entry.isDirectory()) continue;
    if (!SKILL_ID_PATTERN.test(entry.name)) {
      errors.push(
        `${relDir}: invalid skill id "${entry.name}"; must match ${SKILL_ID_PATTERN.source}.`,
      );
      continue;
    }
    if (skills.length >= MAX_SKILLS) {
      errors.push(`More than ${MAX_SKILLS} skills in ${SKILLS_DIRNAME}; ignoring the rest.`);
      break;
    }
    const dirAbs = path.join(workspace, SKILLS_DIRNAME, entry.name);
    let realSkillDir: string;
    let dirStat: fs.Stats;
    try {
      realSkillDir = fs.realpathSync(dirAbs);
      if (!isPathInsideOrEqual(realWorkspace, realSkillDir)) {
        errors.push(`${relDir}: skill directory resolves outside the workspace.`);
        continue;
      }
      dirStat = fs.lstatSync(dirAbs);
    } catch {
      errors.push(`${relDir}: skill directory could not be read.`);
      continue;
    }
    if (dirStat.isSymbolicLink()) {
      errors.push(`${relDir}: symlinked skill directory is rejected.`);
      continue;
    }
    if (!dirStat.isDirectory()) {
      errors.push(`${relDir}: skill directory is not a directory.`);
      continue;
    }
    const fileAbs = path.join(dirAbs, 'SKILL.md');
    const relFile = `${relDir}/SKILL.md`;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(fileAbs);
    } catch {
      errors.push(`${relFile}: missing SKILL.md.`);
      continue;
    }
    if (stat.isSymbolicLink()) {
      errors.push(`${relFile}: symlinked SKILL.md is rejected.`);
      continue;
    }
    if (!stat.isFile()) {
      errors.push(`${relFile}: SKILL.md is not a regular file.`);
      continue;
    }
    if (stat.size > MAX_SKILL_BYTES) {
      errors.push(`${relFile}: exceeds the ${MAX_SKILL_BYTES} byte limit.`);
      continue;
    }
    const read = readSkillFile(fileAbs, realSkillDir, stat);
    if ('error' in read) {
      errors.push(`${relFile}: ${read.error}`);
      continue;
    }
    const parsed = parseFrontmatter(read.text);
    if (!parsed) {
      errors.push(
        `${relFile}: missing or malformed frontmatter (must start with --- and close with ---).`,
      );
      continue;
    }
    const description = String(parsed.fields.description ?? '').trim();
    if (!description) {
      errors.push(`${relFile}: the description field is required.`);
      continue;
    }
    if (!parsed.body) {
      errors.push(`${relFile}: the instructions body is empty.`);
      continue;
    }
    const support = listSupportingFiles(dirAbs, realSkillDir, dirStat);
    if (support.fatal) {
      errors.push(`${relDir}: ${support.verifyError}`);
      continue;
    }
    if (support.budgetExceeded) {
      errors.push(
        `${relDir}: supporting file traversal exceeded its budget (${MAX_SKILL_WALK_ENTRIES} entries total, ${MAX_SKILL_WALK_PER_DIR} per directory); file listing is truncated.`,
      );
    } else if (support.verifyError) {
      errors.push(`${relDir}: ${support.verifyError}`);
    }
    skills.push({
      id: entry.name,
      name:
        String(parsed.fields.name ?? '')
          .trim()
          .slice(0, MAX_SKILL_LABEL_CHARS) || entry.name,
      description: description.slice(0, 500),
      instructions: parsed.body,
      directory: dirAbs,
      files: support.files,
      file: fileAbs,
    });
  }
  return { skills, errors };
}

/** Finds a skill by exact id (ids are lowercase by construction). */
export function findSkill(
  skills: readonly WorkspaceSkill[],
  name: string,
): WorkspaceSkill | undefined {
  return skills.find((skill) => skill.id === name.trim());
}
