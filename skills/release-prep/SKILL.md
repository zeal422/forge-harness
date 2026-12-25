---
name: release-prep
description: "Use for explicit release, version bump, changelog, commit-message, or release-notes prompts in this repository. Handle only the requested sub-scope or combination of sub-scopes: commit-message-only and release-notes-only produce text, changelog-only edits only the requested CHANGELOG content, a version-only bump changes only the package.json version after target approval, and full release preparation requires user confirmation of the proposed target version and notes before any edit."
---

# Release prep

## Hard stop before workflow

- The only allowed tool call before explicit user approval is reading this skill file.
- Make no other tool call and run no command before approval. This explicitly includes `git status`, `ls`, `grep`, reading `AGENTS.md`, `LESSONS.md`, or any other repository file, editing, messaging, delegating, and checking edits from earlier runs.
- If prior context from an interrupted run exists, ignore it for actions until approved.
- Your entire next response must be only a concise workflow proposal plus one confirmation question. Ask whether to use the workflow, change it, or proceed normally, then end the turn and wait. Any other action before approval is a workflow violation.

## Proposal requirements

The proposal must cover:

- Task scope and the exact allowed files.
- Roles and edit ownership.
- Who dispatches the reviewer, if any.
- Verification expected.
- Permissions requested.
- One confirmation question.

Ask about unknowns. Do not guess them.

After approval, proceed without re-asking settled details. Ask again only when scope, roles, risk, or workflow steps change. Commit, push, tag, and release always need separate explicit permission for each action, even after workflow approval.

## Authority

After approval, read `AGENTS.md` and `LESSONS.md`. They are the authority for current repository rules, commands, verification gates, and architecture. This skill owns process only. Keep repository-specific rules out of this skill and do not duplicate `AGENTS.md` content here. When rules overlap, `AGENTS.md` wins.

## Host detection

Detect delegation capability from available tools and context only. Hardcode no host-specific identifiers or assumptions in this skill, including thread IDs, environment IDs, usernames, conversation-specific titles, and model or provider names, and refer to participants by logical role. In prompts and reports, use no host-specific identifiers such as thread IDs, environment IDs, usernames, or conversation-specific titles, but provider or model names are allowed when relevant to the task.

- If thread or delegation tools exist, map the logical roles to user-designated existing threads or agents.
- If subagent tools exist, use them only with permission for that action.
- If no delegation path exists, or the user declines delegation, ask whether to use a single-agent sequential workflow or stop.
- Never invent, switch, or spawn models, threads, or subagents without explicit permission for that action. Workflow approval alone is not permission to spawn subagents or new top-level threads. User-named existing agents and threads are the default.

## Role matrix

- **Requester/user:** approves the workflow and controls every permission gate.
- **Orchestrator:** coordinates, inspects, verifies, and reports. In team mode the orchestrator never edits tracked files, resets or checks out files, commits, pushes, tags, releases, or otherwise mutates repository state, except that it may create and clean up artifacts produced by verification, including the required checks. It must preserve all pre-existing files and artifacts it did not create, `data/`, and `workspaces/`.
- **Implementer:** makes all edits, including version and changelog edits, rollbacks, resets, fixes, and repo-state cleanup other than the orchestrator's own verification artifacts. It never commits, pushes, tags, or releases unless explicitly asked in the current request.
- **Reviewer:** strictly read-only, used when the user requests a separate reviewer. The orchestrator or an approved coordinator dispatches the reviewer with the exact scope, not the implementer unless explicitly assigned. The orchestrator validates the reviewer report and verifies the reviewer changed nothing.
- **Orchestrator-as-reviewer** is allowed when the user says so. The orchestrator still inspects and verifies. If the same agent implemented and reviews, it must disclose that the review is not independent.
- If an implementer lacks a thread-messaging tool for reviewer handoff, it reports that the handoff cannot be done. It must not silently self-review or claim independent review.
- **Single-agent sequential workflow** is allowed only when the user explicitly approves it. The one agent follows the same limits: prepare edits and messages only, and never commit, push, tag, or release without separate explicit permission for each action. It must self-review and disclose that the review is not independent.

## Approval gates

Ask for explicit permission before each of these actions:

- Starting the workflow.
- Messaging or spawning agents or threads.
- Scope or product decisions, including the target version.
- Retrying a failed delegated run, or changing models or threads.
- Committing, pushing, tagging, or releasing. Each action needs its own separate explicit permission. This skill does not perform those actions by default and only prepares text and edits. If the user separately and explicitly authorizes one of those actions, hand it off to the user-approved implementer or execution path, or provide the exact user-run commands when no such path exists. Approval for one action must not imply permission for the others.

## Workflow

1. After approval, read `AGENTS.md` and `LESSONS.md`.
2. Branch on the requested scope. Branches may be combined when the user's request spans multiple sub-scopes, such as a version bump plus a changelog entry: perform only the requested combination. Do not automatically add release-cut work, a new dated `CHANGELOG.md` section, moved unreleased notes, or release notes unless the user requests full release preparation or explicitly requests those parts. Preserve the target-version proposal and approval requirement for any version bump, and ask if the requested combination or changelog section placement is ambiguous.
   - **Commit-message-only:** inspect the current diff and git status and the prior commit style, then produce the house-format Conventional Commit message as text for the user. Follow the `commit-msg` global skill when it is available instead of duplicating its rules. Do not propose a target version or release notes, and make no version or changelog edits. Report using the report contract below and stop.
   - **Changelog-only:** edit only the explicitly requested `CHANGELOG.md` content. Do not require a version proposal, a `package.json` version change, release notes, or a new dated release section unless the user explicitly requested one, and do not perform unrelated packaging or release edits. Ask if section placement or target is ambiguous. Verify the edit, report using the report contract below, and stop.
   - **Release-notes-only:** produce the requested release notes as text. Do not require a version proposal, a `package.json` change, a dated `CHANGELOG.md` section, or changelog edits unless the user explicitly requested them. Report using the report contract below and stop.
   - **Version-only bump:** inspect the current version in `package.json`, propose only the target version, and wait for approval. Then update `package.json` to the approved version, verify, report using the report contract below, and stop. Do not create a dated `CHANGELOG.md` section, move unreleased notes, touch release history, or produce release notes unless explicitly requested. Ask first if the requested scope is unclear about changing changelog history.
   - **Full release preparation:** continue with steps 3 to 8.
3. Inspect the current branch and git status, `package.json`, `CHANGELOG.md`, and prior release and commit style from git log. Propose the target version and the release notes before editing. Wait for approval of that proposal.
4. Update `package.json` to the approved version.
5. Add a new dated `CHANGELOG.md` section for that version. Move only post-release or unreleased notes into it. Keep every released section untouched, except for a factual correction the user explicitly approves.
6. Check for stale version references elsewhere in docs and code, and update any doc that the version change makes inaccurate.
7. Produce a house-format Conventional Commit message and GitHub release notes as text for the user. Follow the `commit-msg` global skill when it is available instead of duplicating its rules. Do not commit, push, tag, or release unless the user separately and explicitly authorized that specific action for handoff under the approval gates above.
8. Verify the prepared tree and report using the report contract below. Committing, pushing, tagging, and releasing stay with the user unless separately and explicitly authorized for handoff under the approval gates.

If code changes or review work are needed, ask whether to switch to the repo-local `team-workflow` skill. The `team-workflow` skill may route release work to this skill after user confirmation. This skill must not silently invoke `team-workflow`.

## Report contract

Follow the verification claims and report rules in `AGENTS.md`. Every report states:

- Scope prepared, with exact HEAD, branch, and working tree state.
- Scope details matched to the requested sub-scope or combination: proposed and applied version and exact changelog sections changed for full release preparation or a requested combination that includes them; applied version only, with no changelog or release-notes change, for a version-only bump. For commit-message-only, release-notes-only, or changelog-only work, and for any other requested combination, state the requested sub-scope or combination and exactly what was or was not changed.
- Commands actually executed, with exact outcomes: test counts and exit codes.
- What each result proves and what it does not prove.
- Static inspection labeled as not executed.
- Verified findings, each with a reproduction or exact code trace.
- Unverified suspicions, listed separately.
- What was not run.
- No release-ready, clean, or verified verdict without executed checks.
- No relayed verdict from another agent without its executed-command evidence.
- Evidence that any reviewer run left the working tree unchanged, when a reviewer was used.
- Whether any review or verification was not independent, when the same agent implemented and reviewed.

## Cleanup and safety

- Clean up temp probes, mutation copies, and scratch files created during the work.
- Leave ports 3000 and 3100 free unless a user-owned server already uses them. Stop only processes you started.
- Keep `PLAN.md` absent.
- Do not touch `data/` or `workspaces/` directly.
- Keep generated artifacts (`coverage/`, `.next/`, test results, build info) out of changes.
- Use plain direct language, sentence-case headings, straight quotes, and no em dashes in prompts, reports, docs, and code comments.
