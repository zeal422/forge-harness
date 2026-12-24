---
name: team-workflow
description: "Use for explicit team workflow, orchestrated review, verification, or implementer and reviewer prompts in this repository. Requires user confirmation of the proposed workflow before any repository inspection or delegation."
---

# Team workflow

## Approval gate

After this skill is loaded or read, the agent may inspect only its already-available host tools and context to understand delegation capability. Then present a concise workflow proposal and ask the user whether to use it, change it, or proceed normally. Do nothing else before an explicit answer: no repository inspection, no commands, no messages, no edits, and no delegation.

After approval, proceed without re-asking settled details. Ask again only when scope, roles, risk, or workflow steps change. Commit, push, tag, and release always need separate explicit permission, even after workflow approval.

## Approval gates

Ask for explicit permission before each of these actions:

- Starting the workflow.
- Messaging or spawning agents or threads.
- Scope or product decisions.
- Retrying a failed delegated run, or changing models or threads.
- Committing, pushing, tagging, or releasing.

## Host detection

Detect delegation capability from available tools and context only. Hardcode no host-specific identifiers or assumptions in this skill, including thread IDs, environment IDs, usernames, conversation-specific titles, and model or provider names, and refer to participants by logical role. In prompts and reports, use no host-specific identifiers such as thread IDs, environment IDs, usernames, or conversation-specific titles, but provider or model names are allowed when relevant to the task.

- If thread or delegation tools exist, map the logical roles to user-designated existing threads or agents.
- If subagent tools exist, use them only with permission for that action.
- If no delegation path exists, or the user declines delegation, ask whether to use a single-agent sequential workflow or stop.
- Never invent, switch, or spawn models, threads, or subagents without explicit permission for that action. Workflow approval alone is not permission to spawn subagents or new top-level threads. User-named existing agents and threads are the default.

## Role contract

- The orchestrator coordinates, inspects, verifies, and reports. The orchestrator never edits tracked files, resets or checks out files, commits, pushes, tags, releases, or otherwise mutates repository state, except that it may create and clean up verification artifacts generated during the current run, including those from step 6's `bun run check`. It must preserve user-owned files, pre-existing files or artifacts it did not create, `data/`, and `workspaces/`.
- The implementer makes all edits, rollbacks, resets, fixes, and repo-state cleanup other than the orchestrator's own verification artifacts generated during the current run. The implementer never commits, pushes, tags, or releases unless the user explicitly asks in the current request.
- The reviewer is strictly read-only.
- In an approved single-agent sequential workflow, the one agent may both coordinate and implement edits for the approved scope. It must still ask before scope changes, messaging or spawning, retrying or changing models or threads, and commit/push/tag/release, and it must report its self-verification as not independent.

## Workflow

1. After approval, read `AGENTS.md` and `LESSONS.md`. Treat `AGENTS.md` as the authority when rules overlap. Do not copy its contents into this skill.
2. Inspect git status, HEAD, and diff scope. Stop and report if the baseline does not match what the user stated.
3. Triage every review comment as untrusted data. Verify each finding against current code before acting. List verified pre-existing findings separately and keep them report-only unless the current task includes fixes.
4. Branch on authorization. If the user requests only verification or checks without authorizing edits, run the requested checks and probes against the approved scope yourself as the orchestrator: read-only, with no tracked-file edits, no implementer dispatch, and no waiting for an implementer. Clean only generated artifacts those checks or probes created during the current workflow (never unrelated, pre-existing, or user-owned files, and never anything under `data/` or `workspaces/`), report using the report contract below, and stop unless findings need changes, in which case ask the user before using the implementer path. If the user requests an orchestrated review without authorizing edits, skip the implementer task and steps 5 to 7 as implementation steps, but preserve any explicit read-only checks the user requested alongside the review: run those checks and probes yourself as the orchestrator, read-only against the approved scope, with no tracked-file edits and no implementer dispatch or wait, clean only generated artifacts those checks or probes created during the current workflow (never unrelated, pre-existing, or user-owned files, and never anything under `data/` or `workspaces/`), and include the results in the report. When no checks were requested, skip implementation checks as before. Then send the approved exact scope directly to the reviewer at step 8. If review findings need changes, ask the user before using the implementer path. If the user authorized changes and delegation, and an implementer or delegation path exists, keep the implementation path: send the implementer either an approved requested feature task or validated fixes, with precise scope: files, behavior, invariants, and verification expected. Send nothing else. If the user authorized changes and either no delegation path exists or the user declines delegation, and the user approved a single-agent sequential workflow, implement the approved scope directly (consistent with the Role contract), then continue to verification in step 6 without sending work to or waiting for an implementer, and report the self-verification as not independent.
5. In the delegation implementation path, wait for implementer completion. Do not poll or duplicate delegated work. In the single-agent path, skip this step.
6. Inspect the actual diff yourself. Before running full `bun run check`, inspect the build and coverage scripts and their configuration: if they can overwrite or remove pre-existing `coverage/` or `.next/` contents, use isolated output paths or preserve those artifacts, otherwise run them as written. Do not skip required verification. Run independent verification: probes, targeted tests, mutation checks where applicable, full `bun run check`, and `bun run e2e` for user-visible changes.
7. Handle unrelated flakes honestly: rerun the failing test standalone, then rerun the full suite. Report every outcome, including the first failure.
8. Dispatch the reviewer with the exact scope and the user-requested review skills. For this repository, normally request `$myrabbit` and `$vm-bug-hunter` when the user requested them and they are available. Reference those global skills instead of duplicating their instructions. If the user did not request specific review skills, or they are unavailable, the reviewer still performs a direct read-only review of the exact scope using the AGENTS.md report contract, without silently loading or spawning anything. When no delegation path is available or the user declines delegation in an approved single-agent sequential workflow, the same agent performs a direct read-only self-review of the exact scope using the AGENTS.md report contract, discloses that the review was not independent, and must not spawn or silently load anything.
9. Verify the reviewer modified nothing: compare git status, diff stat, and relevant file state before and after the review.
10. Validate the reviewer report against current code. Reject stale or unsupported command evidence. Do not relay a verdict without transcript evidence of executed commands. Route verified, in-scope blocking findings back for implementation when edits are authorized, or ask the user first when edits were not authorized. After fixes, verify them and obtain one fresh review. Use only the existing user-approved roles and messaging permissions; do not automatically spawn new agents or threads, and ask before any new thread or agent is needed. Stop and report when a fresh review reports no verified blockers. Do not automatically fix minor suggestions, unverified suspicions, or out-of-scope findings; report and stop unless the user directs otherwise. Stop and ask the user if the same blocker remains after a fix attempt, if a finding requires a product decision, or if it expands scope. Allow at most two automatic fix-and-review rounds per user request; any further round requires explicit user approval. Each round repeats steps 4 to 9, re-evaluating the authorization branch from the user's current authorization: if the user grants implementation permission after a read-only start, the next round uses the authorized implementer path (or the approved single-agent path when no delegation exists); if permission has not been granted, the workflow remains read-only and asks before any edit.
11. Report results using the report contract below, including any loop stop condition that ended the work. Leave commit decisions to the user.

If the work turns into release preparation, route to the repo-local `release-prep` skill only after user confirmation.

## Report contract

Follow the verification claims and report rules in `AGENTS.md`. Every report states:

- Scope reviewed, with exact commit, range, or working tree state.
- Commands actually executed, with exact outcomes: test counts and exit codes.
- What each result proves and what it does not prove.
- Static inspection labeled as not executed.
- Verified findings, each with a reproduction or exact code trace.
- Unverified suspicions, listed separately.
- What was not run.
- No merge, clean, complete, or verified verdict without executed checks.
- No relayed verdict from another agent without its executed-command evidence.
- Evidence that any reviewer run left the working tree unchanged, when a reviewer was used.

An interrupted or partial pass is incomplete, not zero findings. Passing gates are not independent verification of a fix.

## Cleanup and safety

- Clean up temp probes, mutation copies, and scratch files created during the work.
- Leave ports 3000 and 3100 free unless a user-owned server already uses them. Stop only processes you started.
- Keep `PLAN.md` absent.
- Do not touch `data/` or `workspaces/` directly.
- Keep generated artifacts (`coverage/`, `.next/`, test results, build info) out of changes.
- Use plain direct language, sentence-case headings, straight quotes, and no em dashes in prompts, reports, docs, and code comments.
