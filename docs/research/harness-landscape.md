# Coding agent harnesses: what Forge can learn from the big four

Research note, December 2026. Written for Forge maintainers.

> Historical snapshot. Counts, provider names, and roadmap status below describe the codebase at that time. Use the guides in this folder and the top-level README for current behavior.

## Why this report

Forge works. The agent loop streams over SSE, twelve tools run behind a permission system, runs persist in SQLite, credentials encrypt at rest, and 546 tests hold a 94% coverage floor. The open question is what the mature harnesses do that Forge does not. This report reads the current documentation of four leaders (opencode, Claude Code, OpenAI Codex CLI, Gemini CLI), extracts the mechanisms that matter, and turns the differences into a ranked gap list with a build order.

Method: the pages cited at the end were read in December 2026, and mechanism claims below come from those pages. Forge facts come from its own README and docs. DeepSeek models were part of the original brief; they reach Forge through the OpenAI-compatible adapter and need no separate harness study, so the comparison sticks to the four harnesses that define the current ceiling.

## What Forge ships today

A quick inventory, so every gap later is checkable against something concrete.

- Agent loop: streaming SSE with 19 event types, turn limit, abort, mid-run steering (queued messages flush between turns), background subagents with result injection, compaction that summarizes old history at a character budget while keeping tool call/result pairs together.
- 12 tools plus dynamic MCP tools: bash, read/write/edit/list_dir, glob, grep, web_search, fetch_url, todo_write, ask_user, subagent. Each declares a risk class (read, write, execute, network, interactive); bash refines it per call by classifying the command. MCP servers from forge.json join the registry at run start with a conservative write risk.
- Permissions: three modes (auto, default, plan), per-call approval cards with an optional comment fed back to the model, "allow once" and "always allow and remember". Rules from `forge.json` and the database are evaluated before mode logic; remembered approvals persist as project rules in SQLite.
- Workspace snapshots: every mutating tool call is bracketed by a bounded capture, and any message can be rewound (code, conversation, or both) from the message menu.
- Hooks: forge.json HTTP hooks fire preToolUse (can block), postToolUse and runEnd.
- Sandbox: one workspace directory per session, path and symlink escape rejection, bash in a process group with timeout, output caps, minimal env and a blocklist; opt-in bubblewrap namespace isolation with network off and an unsandboxed setup phase.
- Multi-provider: built-in Z.AI plus DeepSeek, OpenAI, Anthropic, OpenRouter, Groq, Ollama. BYOK keys and OAuth tokens encrypted with AES-256-GCM, connection tests in the Providers modal, published pricing converted to an estimated cost per run.
- Headless: `bun run exec` (scripts/forge-exec.mjs) drives a run over the same API from scripts and CI.
- Persistence: SQLite for sessions, messages, tool calls, diffs, usage, todos, credentials, permission rules and snapshots. Transcript export to Markdown.
- Engineering: TypeScript strict, ESLint 9, Prettier, Vitest with enforced thresholds, Playwright e2e, GitHub Actions.

The loop and the safety basics hold up. As of this revision the ranked gaps below have all been built and marked with status notes; the inventory above reflects what ships after the P0/P1/P2 waves.

## opencode

opencode is an open source coding agent that ships as a desktop app (sessions, tabs, diffs, built-in browser), a terminal UI, mobile apps that can start, steer and approve sessions from a phone, and an SDK for driving it from scripts and CI (opencode.ai).

**Providers and login.** The catalog comes from models.dev, and custom providers plug in through config: an OpenAI-compatible endpoint, an env var for the key, and per-model entries that can carry pricing per million tokens, context and output limits, capability flags, request headers and body overrides (opencode.ai/docs/providers). Three OAuth flows ship today: sign in with ChatGPT using a Plus or Pro plan, a Claude login, and a GitHub Copilot device flow. Forge's provider layer already matches this shape, minus the pricing metadata and the model catalog breadth.

**Agents as files.** An agent is a Markdown file: frontmatter sets description, mode (primary or subagent), model preference and permissions, and the body becomes the system prompt. A reviewer agent can deny edit and shell for itself while the primary agent stays unrestricted. Per-agent permission rules append after global rules, and a subagent gets its own permissions, never a subset of the parent's (opencode.ai/docs/agents). Forge hardcodes its single subagent profile in code; opencode makes profiles data.

**Permissions as a rule engine.** Rules are `{ action, resource, effect }` triples with allow, deny and ask, last matching rule wins, and no match defaults to ask. Actions cover read, edit, glob, grep, shell, subagent, skill, question, webfetch, websearch, image generation, external directories, and each MCP server's tools. Resources take glob patterns. The default policy allows everything except asking before reading `.env` files. When a prompt resolves to ask, the client answers once, always, or reject; "always" saves the tool's proposed pattern (a command prefix for shell, a site for webfetch) as a durable, project-scoped allow rule that can never override a configured deny. A shell scanner parses Bash, Zsh, sh and PowerShell before permission checks, and commands it cannot safely analyze fail if a deny rule applies. A separate policies layer can hard-deny after everything else (opencode.ai/docs/permissions). This is two generations ahead of Forge's mode-plus-risk-class model: it remembers decisions, and it reasons about command structure.

**Snapshots and undo.** Every model step takes two snapshots, one before the model call and one after the result, stored in a separate internal git object database that never touches your branches or index. The assistant message records which paths changed, so `/undo` can stage a rollback, restore exactly those files, and put the removed prompt back in the composer for editing; `/redo` cancels the staged rollback. You can revert to any earlier message, and conversation undo works even outside a git repo (opencode.ai/docs/snapshots). Forge shows diffs but cannot restore anything.

The docs also list Skills, Commands, Plugins, MCP servers, Formatters, Compaction, Policies and a "Code Mode" that permissions can deny via an `execute` action. That catalog is the feature surface to watch.

## Claude Code

Claude Code has the deepest permission and automation design of the four.

**Six permission modes.** default (prompts before most edits, shell and network), acceptEdits, plan, auto (a background classifier reviews actions instead of you), dontAsk (auto-denies anything that would prompt, for unattended runs) and bypassPermissions. Two managed settings can forbid auto and bypass modes outright, and a denyInsteadOfPrompting flag turns prompts into denials so unattended sessions keep moving (code.claude.com/docs/en/permissions).

**Rule syntax with real parsing.** Rules are allow/ask/deny entries like `Bash(npm run *)`, `Read(./.env)`, `WebFetch(domain:example.com)` and `mcp__server__tool`, evaluated deny first, then ask, then allow. A bare-name deny removes the tool from the model's context entirely. The Bash matcher understands compound commands: it splits on `&&`, `||`, `;`, `|` and newlines and requires every subcommand to be allowed. It strips wrappers such as `timeout`, `nice` and bare `xargs` before matching, treats a fixed set of commands (ls, cat, head, grep, diff, read-only git and friends) as read-only so they never prompt, and adds a check on redirection targets. Approving with "yes, and don't ask again" saves the rule to `.claude/settings.local.json` at the repository root, permanently for commands and domains, until session end for file edits. Permission prompts accept an attached comment: on deny, the comment becomes the reason sent to Claude and it keeps working; on approve, the comment arrives after the result (code.claude.com/docs/en/permissions). Forge feeds denial reasons back but has no comment channel and no saved rules.

**Hooks.** Around 30 lifecycle events fire, from PreToolUse and PostToolUse to PermissionDenied, PreCompact, SubagentStart, FileChanged and Stop. Five hook types exist: shell commands, HTTP posts, MCP tool calls, single-turn prompt evaluations, and an experimental type that spawns a subagent to verify a condition. Hooks can block an action, rewrite tool inputs, inject context and return permission decisions. They configure at user, project, local, managed, plugin and frontmatter level, and up to 12 prompt-type hooks run in parallel (code.claude.com/docs/en/hooks). This is the extensibility layer Forge entirely lacks.

**Checkpointing.** Every prompt that starts a turn creates a checkpoint; the last 100 are kept and survive session resume. `/rewind` restores code and conversation together, either alone, or summarizes the conversation from that point. Only changes made by file editing tools are tracked; bash effects and subagent edits are not restored (code.claude.com/docs/en/checkpointing).

**Subagents.** Defined as Markdown with frontmatter: tools, disallowedTools, model, permissionMode, maxTurns, skills, MCP servers, hooks, memory, background flag. Custom subagents spawned from the main conversation default to background, results land in a task panel, and there is a concurrency limit (code.claude.com/docs/en/sub-agents). Forge's subagent tool is close in spirit (isolated context, restricted tool set) but has no user-defined profiles and no background execution.

The docs index also lists a Bash sandbox with filesystem and network isolation, cloud and self-hosted environments, an advisor tool for escalating hard decisions, output styles, and voice dictation.

## Codex CLI

Codex separates capability from consent, which is the cleanest security model of the four.

**Two independent layers.** Sandbox mode decides what is technically possible (read-only, workspace-write, with a full-access escape hatch). Approval policy decides when the user is asked. Locally the sandbox is OS-enforced, with network access off and writes confined to the active workspace by default (developers.openai.com/codex/sandbox). The Auto preset pairs workspace-write with on-request approvals: it reads, edits and runs commands in the working directory without asking, and escalates for anything else.

**Approval triggers are explicit.** Codex asks when the agent edits outside the workspace, runs a command that needs network, or calls an MCP tool that advertises side effects or a destructive annotation. A safety monitor can pause tasks that look unsafe (learn.chatgpt.com/docs/agent-approvals-security). Projects can set `trust_level = "untrusted"` in `~/.codex/config.toml`, which forces approval per command and disables the project's own local configuration, a defense against poisoned repo configs. Forge has no concept of untrusted project configuration because it has no project configuration at all.

**Two-phase cloud runtime.** In Codex Cloud, a setup phase gets network and secrets, then the agent phase runs offline by default with secrets removed (learn.chatgpt.com/docs/agent-approvals-security). Splitting dependency installation from agent execution is a pattern Forge could apply to its bash tool: a setup step with network, then a locked-down step without.

**Automation surface.** `/init` writes an AGENTS.md memory file, `codex mcp` attaches servers, `codex resume` reopens or searches past chats, `codex exec` runs non-interactive for pipelines, and `/model` switches models and reasoning effort (developers.openai.com/codex/cli).

## Gemini CLI

Gemini CLI is the open source terminal agent from Google. It runs a reason-and-act loop with built-in file, shell, web fetch and web search tools plus local and remote MCP servers (docs.cloud.google.com/gemini/docs/codeassist/gemini-cli). The repo README lists checkpointing to save and resume conversations, GEMINI.md context files for persistent project memory, custom slash commands, extensions, sandboxing, trusted folders that gate execution per directory, a VS Code companion, headless mode, Google OAuth or API key or Vertex auth, and OpenTelemetry telemetry (github.com/google-gemini/gemini-cli).

One caveat: the project page states Gemini CLI is being replaced by Antigravity (geminicli.com). Its ideas still matter, but the implementation is in transition, so weight it less than the other three.

## Feature matrix

| Capability                    | Forge                    | opencode                   | Claude Code          | Codex CLI          | Gemini CLI      |
| ----------------------------- | ------------------------ | -------------------------- | -------------------- | ------------------ | --------------- |
| BYOK keys, multiple providers | yes (6 + built-in)       | yes (200+ catalog)         | first-party accounts | one vendor         | yes             |
| OAuth login                   | yes                      | yes                        | yes                  | yes                | yes             |
| Permission modes              | 3                        | rules + per-agent policies | 6 modes              | sandbox x approval | trusted folders |
| Pattern-based rules           | yes (forge.json + saved) | yes                        | yes                  | partial            | no              |
| Approvals persist across runs | yes                      | yes                        | yes                  | partial            | partial         |
| Approval comments             | yes                      | no                         | yes                  | no                 | no              |
| OS-level sandbox              | opt-in (bubblewrap)      | not documented             | yes                  | yes                | yes             |
| Compound command parsing      | yes                      | yes                        | yes                  | not documented     | not documented  |
| Read-only bash auto-allow     | yes                      | no                         | yes                  | partial            | no              |
| MCP                           | yes (stdio)              | yes                        | yes                  | yes                | yes             |
| Hooks or plugins              | yes (HTTP hooks)         | yes                        | yes                  | no                 | partial         |
| User-defined subagents        | no                       | yes                        | yes                  | no                 | no              |
| Background subagents          | yes (max 3)              | partial                    | yes                  | partial            | no              |
| Project instruction file      | yes                      | yes                        | yes                  | yes                | yes             |
| Checkpoints or undo           | yes (snapshots + rewind) | yes                        | yes                  | resume only        | yes             |
| Mid-run steering              | yes                      | partial                    | yes                  | partial            | no              |
| Compaction controls           | basic + smallModel       | configurable               | yes                  | not documented     | not documented  |
| Headless or CI mode           | yes (forge exec)         | yes                        | yes                  | yes                | yes             |
| Cost metadata per model       | yes (published rates)    | yes                        | partial              | no                 | no              |
| Telemetry                     | no                       | not documented             | not documented       | not documented     | yes             |

Blanks mean the pages I read did not cover it, not that the feature is absent.

## Where Forge already matches

Three things are genuinely at parity. The streaming event protocol is as rich as anything described in the four docs, with 16 event types covering approvals, questions, todos, compaction and subagent progress. Subagents with isolated context and restricted tools match the core mechanism in Claude Code and opencode. And the provider layer (BYOK, encrypted storage, OAuth, connection tests, environment fallbacks) mirrors what opencode ships, at smaller catalog scale. The engineering discipline also stands out: none of the four publishes a coverage floor the way Forge's Vitest thresholds do.

## The gaps, ranked

**1. Nothing persists. A config file plus remembered approvals.** Forge's entire configuration is environment variables, and "always allow this tool" dies with the run. Every leader reads a project-scoped config, and two of them remember approvals: Claude writes allow rules to `.claude/settings.local.json` at the repo root, and opencode saves the tool's proposed pattern as a durable project rule that a configured deny always beats. This is the highest-value gap because it changes daily friction the most: the fifth `npm test` approval is pure loss. Build: a `forge.json` (zod schema in a new `lib/config.ts`), a permissions table in `lib/db.ts` storing `(tool, pattern, scope)`, pattern evaluation in `evaluatePermission` before mode logic, and an approval card button that saves the proposed pattern, command prefix for bash, domain for fetch_url.

> **Status: implemented (December 2026).** `lib/config.ts` loads a strict-schema `forge.json` with `permissions.allow` / `permissions.deny` rule strings and reports schema errors instead of crashing. `lib/db.ts` gained a `permission_rules` table (tool, pattern, effect, scope, session_id) with dedupe on save. `evaluatePermission` now takes rules plus a per-tool specifier and orders: deny rules first, then risk defaults, plan gate, allow rules, run allowlist, mode. "Always allow and remember" derives the pattern (`bash(prefix*)`, `write_file(dir/**)`, `fetch_url(domain:host)`, bare tool otherwise) via `proposeRule` and stores it as a project rule. Rules live at `/api/permissions` (GET/POST/DELETE); the run allowlist still covers the allow-once case.

**2. No extensibility. MCP, hooks, custom agents.** All four harnesses support MCP; Forge's registry is a static list of 12 tools. Claude's hook events and opencode's Markdown agents show the second order of extensibility: behavior users can add without forking. Forge's dispatch is already generic (name, schema, risk, executor), so MCP tools can enter the registry as data with a conservative write risk by default. Start with a stdio MCP client in `lib/tools/mcp.ts`, per-server enablement in `forge.json`, and MCP tool calls surfaced as normal tool_call events in the SSE protocol. HTTP hooks (PreToolUse, PostToolUse, RunEnd) can reuse the existing emit pipeline: a non-2xx or a `{ decision: "deny" }` body blocks the call.

> **Status: implemented (December 2026), both halves.** `lib/tools/mcp.ts` ships a stdio MCP client: newline-delimited JSON-RPC 2.0, initialize handshake, `tools/list`, `tools/call`, per-request timeouts, server→client request refusal, and stderr capture. `forge.json` gains `mcpServers` (command, args, env, enabled); servers connect at run start, tools register under sanitized `mcp_<server>_<tool>` names with a conservative `write` risk, appear as normal tool_call/tool_result events, and the processes are killed when the run ends. `forge.json` also gains `hooks` (`preToolUse`, `postToolUse`, `runEnd`, http/https only, 5s timeout): a preToolUse hook blocks the call on a non-2xx status or a `{decision:"deny"}` body, postToolUse fires with the truncated result, runEnd fires with the final stats. Verified by `tests/tools/mcp.test.ts` against a real child-process fake server and `tests/agent/hooks.test.ts` with an injected fetch. Custom Markdown agents remain out of scope for now.

**3. No project memory. Instruction files.** Codex has `/init` writing AGENTS.md, Gemini reads GEMINI.md, Claude reads CLAUDE.md, opencode has an Instructions system. Forge rebuilds the system prompt from git status and todos and ignores anything the repo says about itself. Build: `buildSystemPrompt` reads AGENTS.md, CLAUDE.md or GEMINI.md (first match, 8KB cap), appends it under a project instructions heading, and the workspace panel shows whether one was found. Half a day, and the model stops re-learning each repo from scratch.

> **Status: implemented (December 2026).** `collectProjectInstructions` in `lib/agent/prompts.ts` checks AGENTS.md, CLAUDE.md, GEMINI.md in that order (empty files and directories skipped), caps content at 8KB with a byte-safe cut, and `buildSystemPrompt` appends it under "Project instructions" with a note that repo guidance wins over generic advice. The loop collects instructions once per run; the workspace API returns `instructionsFile` and the workspace panel shows a badge when one is loaded.

**4. No undo. Snapshots per message.** opencode takes two snapshots per step in an internal git object database and records changed paths per message; Claude checkpoints each turn and can restore code, conversation or both. Forge shows the diff but has no restore path. Build: a snapshots table keyed by message id storing the affected paths and blob hashes, a rewind endpoint, and a message menu with restore code, restore conversation, or both. The per-session workspace makes this easier than for the leaders: nothing outside the workspace needs protecting.

> **Status: implemented (December 2026).** `lib/agent/snapshots.ts` captures the workspace state (hashes plus bounded contents) before the first mutating tool call of each assistant message and diffs it afterwards; changed files land in a `snapshots` table keyed by that message, pruned to the newest 100 per session with per-file (256KB) and per-capture (8MB) caps. Capped files are restored as honest skips, never guesses. `POST /api/sessions/[id]/rewind` takes `{messageId, mode: code|conversation|both}`, replays later snapshots in reverse, and (for conversation) transactionally deletes later messages, tool calls and snapshots. Every user message gets a hover "rewind" menu with the three modes, and the workspace panel refreshes after restore. Verified live: a run that created `note.txt` was rewound to the prompt before it and the file was removed.

**5. Bash policy is a substring blocklist.** Forge checks the whole command string against deny patterns. That answers one question, does the string look dangerous, and cannot answer the two that reduce friction: is this subcommand read-only, and which part of a compound command was already approved. Claude splits compound commands and requires every subcommand to pass, strips wrappers, keeps a read-only set that never prompts, and checks redirection targets; opencode ships a scanner across four shells. Build in `lib/tools/bash.ts`: split on operators, evaluate each subcommand, add the read-only allowlist so default mode stops prompting for `ls` and `cat`, keep the blocklist as the final deny.

> **Status: implemented (December 2026).** `lib/tools/bash.ts` now splits commands on `&& || ; | &` and newlines with quote awareness, strips `timeout`, `nice`, `nohup`, `command`, `exec`, `stdbuf`, `env` wrappers and env assignments, and classifies each subcommand against a read-only allowlist (file inspection commands, guarded `git` subcommands like `branch`/`remote`, version-only invocations, `find` without `-delete`/`-exec`). Output redirects, process substitution and command substitution (`$()`, backticks, even double-quoted) force `execute`. The class feeds a new `evaluateRisk` hook on `ToolDefinition`, so `ls && git status` runs without approval in default mode while anything ambiguous still prompts; the blocklist remains the final deny inside `runBash`.

**6. The sandbox is software-only and the network is open.** Forge's own docs call the bash sandbox "a blocklist, not a jail", and nothing stops a bash command from opening sockets. Codex enforces its sandbox at the OS level with network off by default, and Claude lists a Bash sandbox with filesystem and network isolation. Build: opt-in namespace isolation for `runBash` (bubblewrap or landlock where available), a network-off default flag in `forge.json`, and a setup-phase pattern borrowed from Codex Cloud for dependency installation, network on, then locked down.

> **Status: implemented (December 2026), opt-in.** `forge.json` gains `sandbox: { mode: off|namespace, network: bool, setup: string[] }`. With `mode: "namespace"`, `lib/tools/sandbox.ts` wraps every bash command in bubblewrap: filesystem read-only except the session workspace, private /tmp, `--die-with-parent --unshare-all` (network off unless `network: true`), and `HOME` pinned inside the workspace so build caches cannot escape. Bubblewrap needs unprivileged user namespaces, so availability is probed once and cached; when the probe fails the command runs under the software sandbox with an explicit warning in the tool output. The failure mode is visible, not silent. The Codex-style two-phase pattern lands as `sandbox.setup`: those commands run unsandboxed with network on before the loop starts, results stream as `subagent_log` events, and a failing setup command is logged without aborting the run. Note the probe result on a host without namespace privileges: Forge says so and keeps going.

**7. One run at a time, no steering.** Forge blocks switching sessions mid-run and rejects input while a run is active. Claude accepts messages mid-turn and runs subagents in the background by default. Build: queue composer submissions in the run registry and flush them between turns, and let subagents run with a completion event instead of a parked promise. The SSE and registry architecture already separates runs per session, so this is scheduling work rather than a rewrite.

> **Status: implemented (December 2026), both halves.** Steering: `POST /api/sessions/[id]/messages` queues the message in the run registry instead of returning 409; the loop flushes the queue at every turn boundary, persists each message, and emits a `user_message` event so every client sees it (the composer replaces its optimistic local copy with the persisted one). Verified live against the running server: a steering note queued during a 40-second bash call arrived at turn 2 and the model honored it in its final answer. Background subagents: the `subagent` tool gains `background: true`. The call returns immediately (max 3 concurrent), each finished result is injected at the next turn boundary as a `[Background subagent completed|failed]` user message, and anything still running when the loop ends is awaited briefly and flushed to the transcript by the session runner. Mid-run session switching stays blocked on purpose: one active run per session remains the safety model.

**8. Token counts, not money, and no cheap-model routing.** opencode's model entries carry input, output and cache pricing per million tokens plus context and output limits; Forge stores token totals only. Titles, compaction summaries and connection tests do not need the session's frontier model. Build: a small pricing map in the provider registry, cost alongside tokens in run stats, and a `forge.smallModel` config that routes compaction summaries and session titles.

> **Status: implemented (December 2026).** `lib/pricing.ts` holds published per-model rates ([input, output] USD per Mtoken) for the built-in catalog. Unknown models report zero cost rather than a guess, and local models are free. The loop accumulates `costUsd` per turn, persists it in `stats_json`, adds it to `run_completed` stats and the run panel ("est. cost" card via `formatCost`), and forge-exec prints it in its summary line. `forge.smallModel` routes the compaction summarizer to a cheaper model on the same provider (test-verified by forcing compaction and watching which model the first request targets). Headless mode ships as `scripts/forge-exec.mjs` (`bun run exec`): it creates or resumes a session, streams the run, prints text to stdout and progress (turns, tool calls, approvals, final cost) to stderr, and exits 0 only on a completed run, the `codex exec` / `opencode run` pattern over Forge's existing API.

**9. Approval and input ergonomics.** Claude's prompts accept a comment that becomes the denial reason, and opencode proposes the exact pattern it would save when you answer "always". Forge's cards are allow/deny only and the composer is text-only, so screenshots and logs must be pasted as text. Build: a comment field on approval cards fed back like the denial reason already is, and pattern proposals on the always button. Image attachments can wait until a task demands them.

> **Status: implemented (December 2026), comment half; pattern proposals were already done with gap 1.** Approval cards gain an optional note (2000 chars) sent with the decision. A denial comment becomes the tool result the model reads (`Permission denied by the user: <comment>. Do not retry...`), and an approval comment lands in the conversation as `[Note attached to your approval of <tool>]` before the next turn. `/api/approvals` validates and passes the comment through the registry's `ApprovalResponse`. Image attachments stay deferred until a task demands them.

## Build order

**P0, one week, no protocol changes.** forge.json plus persistent allow rules (gap 1), instruction files (gap 3), bash subcommand analysis with a read-only allowlist (gap 5). Each is small, testable in the existing suites, and compounds: remembered approvals only work well once bash rules are per-subcommand.

> **Status: P0 shipped (December 2026).** All three items landed with no protocol changes; test count grew to 356 and the verify pipeline (typecheck, lint, format, coverage thresholds) plus the 12-test Playwright suite still pass. Live validation also caught and fixed a pre-existing loop bug: on persisted runs the triggering user message was persisted after the history snapshot but never added to the model context, so first runs sent a system-only request (the gateway rejected it with an invalid-messages error) and follow-up runs were blind to the new prompt. `refreshSystem` now inserts the system slot instead of overwriting index 0, and the persisted prompt is appended to history. Gaps 2, 4 and 6-9 shipped later (see the P1/P2 status notes below).

> **Status: full security and correctness audit complete (December 2026).** A verified audit pass. Every finding was reproduced empirically before fixing, and each fix ships with a regression test. 430 tests pass, coverage 97/94/97/97, all 12 Playwright e2e green, and the fixes were probed live against the running server. What the audit found and fixed:
>
> - **Sandbox escape (critical, gap 5 area):** `grep --glob "../x/**"` resolved outside the workspace and read arbitrary host files; `glob` leaked outside paths the same way. Both tools now filter matches with a workspace containment check (`lib/tools/search.ts`).
> - **Blocklist bypasses (gap 5):** `rm -rf /\nls`, `rm --recursive --force /` and `rm -rf /*` slipped past the `$`-anchored regex (newlines are separators for bash, not for `$`). Detection now normalizes newlines and checks `rm` invocations token-by-token (long flags, globs, quoted flags, home targets). Fork bombs split across lines are caught too.
> - **Read-only misclassification (gap 5):** `sort -o file`, `tree -o`, `date -s`, `hostname <name>`, `git reflog expire/delete`, `git branch <name>`, `git diff --output/--no-index/--ext-diff`, `git grep -O` all executed without approval. The allowlist now rejects these flags per-command; `git -C/-c` prefixes are handled so genuinely read-only forms still skip approval.
> - **LLM adapters:** the Z.AI client ignored mid-stream `error` chunks (silent empty runs on the default provider). It now throws like the OpenAI-compatible client; both clients abort the in-flight attempt before retrying so failed SSE streams no longer accumulate sockets.
> - **API hardening:** mutating routes enforce same-origin (403 on mismatched `Origin`), request bodies are capped at 1 MB (413), permission-rule POSTs validate the tool and pattern (400 instead of storing silently-dead rules), and session ids are format-checked before becoming workspace directory names.
> - **Reliability:** session stats merge is transactional (no lost counters between concurrent runs), `listSessions` is capped at 200, `write_file` onto a directory returns a tool error instead of raw EISDIR, and the workspace panel no longer leaks unhandled rejections on refresh.
> - **UI hardening:** the OAuth completion listener now checks `event.origin` before trusting `postMessage` payloads.

**P1, two to three weeks, the extensibility wave.** MCP stdio client (gap 2), snapshots and undo (gap 4), HTTP hooks (gap 2). MCP first, since every leader supports it and Forge's registry accepts dynamic tools with minor work. Snapshots reuse the workspace isolation that already exists.

> **Status: P1 shipped (December 2026).** All three items landed and are marked under gaps 2 and 4 above. Test count grew from 430 to 546 with the new suites (hooks, snapshots, background queue, MCP client, sandbox, pricing, db snapshots, loop features, session-runner features); the verify pipeline still gates coverage at 94 and all 12 Playwright e2e tests pass. The queue also surfaced and fixed a real bug: a `Promise.race` against an already-resolved sentinel always settles with the sentinel, which would have made background-result polling a silent no-op. Replaced with a registration-order sentinel that correctly favors a settled task.

**P2, when the foundations hold.** OS-level sandbox with network-off default (gap 6), mid-run steering and background subagents (gap 7), headless `forge exec` over the existing API plus cost tracking and small-model routing (gap 8), approval comments and pattern proposals (gap 9).

> **Status: P2 shipped (December 2026).** All four items landed and are marked under gaps 6-9 above. Live validation on the running server covered steering end to end, snapshot capture plus rewind (file removal), forge-exec (exit code, streaming, cost line), and the namespace-sandbox fallback warning; the remaining paths (hooks, background subagents, smallModel, approval comments) are covered by the new unit suites. Custom Markdown agents and image attachments are the only roadmap items intentionally left open.

> **Status: roadmap complete + hardening pass (December 2026).** The two deferred items shipped: custom Markdown agents (`.forge/agents/<name>.md` with frontmatter: description, tool restriction, model override, turn budget, resolved by name through the subagent tool and listed in the system prompt) and image attachments (paste/drop/attach in the composer → validated in `lib/agent/images.ts` → persisted on the message → vision input through the OpenAI-compatible, Anthropic and Z.AI adapters). A second audit pass fixed what the first left behind: MCP tools no longer leak between concurrent runs (the process-global dynamic-tool registry is gone; tools travel through RunDeps), a throw between registry.start() and the loop can no longer brick a session (try/finally lifecycle), provider SSE streams flush their final frame instead of dropping it, tool-call deltas key by call id (no more merged parallel calls), "always allow" remembers the scoped rule for the rest of the run instead of the bare tool, a timed-out tool is aborted rather than left running, compaction shrinks oversized tool results when nothing can be dropped, usage is requested (`stream_options.include_usage`) with an estimate fallback, and the UI rehydrates pending approvals after a reload, aborts the live stream on Stop, survives boot failures with a retry screen, and renders attachment thumbnails. Test count grew to 589.

Two things to not chase: a terminal UI and voice input. Forge's web UI with inline approval cards, diff views and a workspace panel is already a differentiator over the TUI-first tools; the mobile-approval story opencode sells is mostly there in the responsive layout.

## Sources

- opencode homepage and product surface: https://opencode.ai
- opencode agents (Markdown agents, modes, per-agent permissions): https://opencode.ai/docs/agents
- opencode permissions (rule engine, shell scanner, saved approvals, policies): https://opencode.ai/docs/permissions
- opencode snapshots (undo, redo, internal git object store): https://opencode.ai/docs/snapshots
- opencode providers (models.dev, OAuth flows, custom providers, model metadata): https://opencode.ai/docs/providers
- Claude Code permissions (modes, rule syntax, compound commands, saved rules): https://code.claude.com/docs/en/permissions
- Claude Code hooks (events, hook types, configuration): https://code.claude.com/docs/en/hooks
- Claude Code checkpointing (/rewind, retention, limits): https://code.claude.com/docs/en/checkpointing
- Claude Code subagents (frontmatter, background, tools): https://code.claude.com/docs/en/sub-agents
- Codex CLI overview (/init, MCP, resume, exec, model config): https://developers.openai.com/codex/cli
- Codex sandbox overview: https://developers.openai.com/codex/sandbox
- Codex approvals and security (layers, triggers, two-phase runtime, trust levels): https://learn.chatgpt.com/docs/agent-approvals-security
- Gemini CLI repository and README feature list: https://github.com/google-gemini/gemini-cli
- Gemini CLI ReAct loop description: https://docs.cloud.google.com/gemini/docs/codeassist/gemini-cli
- Gemini CLI transition note: https://geminicli.com
