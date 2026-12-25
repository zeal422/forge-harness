import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function read(file: string): string {
  return fs.readFileSync(path.join(process.cwd(), file), 'utf8');
}

const team = read('skills/team-workflow/SKILL.md');
const release = read('skills/release-prep/SKILL.md');
const agents = read('AGENTS.md');

function hardStopBlock(text: string): string {
  const start = text.indexOf('## Hard stop before workflow');
  const end = text.indexOf('\n## ', start + 1);
  return text.slice(start, end);
}

const HOST_IDENTIFIERS =
  /\/home\/|\b[k]ain\b|ses_[a-z0-9]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\bopencode\b|\b[M]use\b|claude|gpt-|codex|kimi/i;

describe('repo-local workflow skills', () => {
  it('includes an identical hard-stop block in both skills', () => {
    const teamBlock = hardStopBlock(team);
    const releaseBlock = hardStopBlock(release);
    expect(teamBlock.length).toBeGreaterThan(0);
    expect(releaseBlock).toBe(teamBlock);
    for (const phrase of [
      'only allowed tool call before explicit user approval is reading this skill file',
      '`git status`',
      '`ls`',
      '`grep`',
      '`AGENTS.md`',
      '`LESSONS.md`',
      'ignore it for actions until approved',
      'entire next response must be only a concise workflow proposal plus one confirmation question',
      'then end the turn and wait',
      'workflow violation',
    ]) {
      expect(teamBlock).toContain(phrase);
    }
    // The hard-stop block sits before every other section in both files.
    for (const text of [team, release]) {
      expect(text.indexOf('## Hard stop before workflow')).toBeLessThan(
        text.indexOf('## Proposal requirements'),
      );
      expect(text.indexOf('## Hard stop before workflow')).toBeLessThan(
        text.indexOf('## Role matrix'),
      );
    }
  });

  it('covers the role matrix, proposal, authority, and report rules in both skills', () => {
    for (const text of [team, release]) {
      for (const phrase of [
        '## Proposal requirements',
        'exact allowed files',
        'edit ownership',
        'Who dispatches the reviewer',
        'Verification expected',
        'Permissions requested',
        'One confirmation question',
        'Ask about unknowns. Do not guess them.',
        '## Authority',
        'owns process only',
        '## Role matrix',
        'Requester/user',
        'Orchestrator-as-reviewer',
        'dispatches the reviewer with the exact scope, not the implementer unless explicitly assigned',
        'lacks a thread-messaging tool for reviewer handoff',
        'handoff cannot be done',
        'must not silently self-review or claim independent review',
        'disclose that the review is not independent',
        '## Report contract',
        'Commands actually executed',
        'test counts and exit codes',
        'Static inspection labeled as not executed',
        'Unverified suspicions, listed separately',
        'What was not run',
        'when a reviewer was used',
        '## Cleanup and safety',
        'Leave ports 3000 and 3100 free',
        'Keep `PLAN.md` absent',
        'Do not touch `data/` or `workspaces/` directly',
        'no em dashes',
      ]) {
        expect(text).toContain(phrase);
      }
    }
  });

  it('keeps permission gates explicit in both skills', () => {
    for (const text of [team, release]) {
      expect(text).toContain('## Approval gates');
      expect(text).toContain('Messaging or spawning agents or threads');
      expect(text).toContain('Retrying a failed delegated run, or changing models or threads');
      expect(text).toContain('Committing, pushing, tagging, or releasing');
    }
    expect(release).toContain('Each action needs its own separate explicit permission');
    expect(release).toContain('Approval for one action must not imply permission for the others');
    expect(team).toContain(
      'never commits, pushes, tags, or releases unless explicitly asked in the current request',
    );
  });

  it('covers the team-workflow branches and bounded loop', () => {
    for (const phrase of [
      'Verification-only',
      'no implementer dispatch',
      'Review with requested checks',
      'Review-only',
      'Authorized delegation',
      'Approved single-agent',
      'user declines delegation',
      'without sending work to or waiting for an implementer',
      'wait for implementer completion. Do not poll or duplicate delegated work',
      'inspect the build and coverage scripts and their configuration',
      'isolated output paths or preserve those artifacts',
      'Do not skip required verification',
      'full `bun run check`',
      '`bun run e2e` for user-visible changes',
      'Rerun the failing test standalone, then rerun the full suite',
      'separate reviewer',
      "Re-evaluate the authorization branch from the user's current authorization",
      'at most two automatic fix-and-review rounds',
      'Any further round requires explicit user approval',
      'Stop and ask the user if the same blocker remains after a fix attempt',
      'requires a product decision',
      'or if it expands scope',
      'Do not automatically fix minor suggestions, unverified suspicions, or out-of-scope findings',
    ]) {
      expect(team).toContain(phrase);
    }
  });

  it('covers every release-prep scope branch and combination rule', () => {
    for (const phrase of [
      'Commit-message-only',
      'Changelog-only',
      'Release-notes-only',
      'Version-only bump',
      'Full release preparation',
      'Branches may be combined',
      'perform only the requested combination',
      'Do not automatically add release-cut work',
      'Preserve the target-version proposal and approval requirement for any version bump',
      'ask if the requested combination or changelog section placement is ambiguous',
      'applied version only, with no changelog or release-notes change, for a version-only bump',
      'state the requested sub-scope or combination and exactly what was or was not changed',
      'hand it off to the user-approved implementer or execution path',
      'provide the exact user-run commands when no such path exists',
    ]) {
      expect(release).toContain(phrase);
    }
  });

  it('links both skills from AGENTS.md with the confirmation rule', () => {
    expect(agents).toContain('skills/team-workflow/SKILL.md');
    expect(agents).toContain('skills/release-prep/SKILL.md');
    expect(agents).toContain(
      'Reading the matching skill file is the only allowed action before user confirmation',
    );
    expect(agents).toContain(
      'Then stop and ask for confirmation before any command, other file read, edit, message, or delegation',
    );
  });

  it('rejects em dashes and host-specific identifiers in both skills', () => {
    for (const text of [team, release]) {
      expect(text).not.toContain('—');
      expect(text).not.toMatch(HOST_IDENTIFIERS);
      expect(text).not.toContain('/tmp/');
    }
  });
});
