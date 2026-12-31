# Forge

Forge is a full-stack LLM harness for coding tasks. The model does the coding; Forge is everything around it: a tool registry, a permission system, a persistent event history, a streaming agent loop and a workspace-aware UI.

The agent can read and edit files, run shell commands, search a codebase, browse the web, keep a task list, ask the user questions, delegate isolated work to subagents, and verify its own changes with tests and linters. Every mutating action shows up in the transcript and goes through the permission system.

Agents working in this repo should read `AGENTS.md` and `LESSONS.md` before editing. The first contains the architecture, security, comment, and verification rules. The second records guarded failure modes from past fixes, and Forge loads it into every run automatically.

## Features

- **Streaming agent loop**: SSE events for text deltas, tool calls, approvals, questions, token usage, cost, steering messages and run completion.
- **13 tools plus MCP**: bash, read/write/edit files, list directories, glob, grep, web search, URL fetch, todo list, ask-user, subagent and skill loading, plus MCP servers from `forge.json` that join the registry per run with a conservative write risk (never shared across concurrent runs).
- **Custom Markdown agents**: define specialized subagents in `.forge/agents/<name>.md` (description, tool restriction, model override, turn budget; whole files capped at 256 KiB) and delegate to them by name through the `subagent` tool.
- **Runtime workspace skills**: define project skills in `.forge/skills/<id>/SKILL.md` with YAML frontmatter. The system prompt lists only skill ids, labels, and descriptions (progressive disclosure); the model loads the full instructions on demand with the `skill` tool, which returns the body, the skill base directory, and supporting file paths.
- **Layered instructions**: a user-level global file, the root project instruction file, nested subdirectory instructions, and path-scoped rules in `.forge/rules/` all load into the prompt with explicit precedence (global defaults, then root, then deeper nested directories, then matching rules), plus the `LESSONS.md` log.
- **Image attachments**: paste, drop or attach screenshots (up to 4 per message). Endpoints that accept images receive them as vision input. Text-only endpoints receive an explicit note instead.
- **Permission system**: `auto`, `default` (approval before writes and shell) and `plan` (read-only). Approvals support "allow once", "always allow" and an optional comment that is fed back to the model. "Always allow" remembers a scoped rule such as a command prefix, a directory or a domain, never the bare tool.
- **Mid-run steering**: messages sent while a run is active are queued and delivered at the next turn boundary; subagents can run in the background (max 3) with results injected into the conversation.
- **Snapshots & rewind**: the workspace state is captured around mutating tool calls; every user message offers rewind of code, conversation, or both.
- **HTTP hooks**: `preToolUse` (can block a call), `postToolUse` and `runEnd` hooks configured in `forge.json`. Plan mode skips hooks along with setup commands and MCP startup, and an untrusted workspace (workspace panel toggle, captured at run start) skips hooks, setup commands, and MCP startup in every mode. In trusted workspaces, `default` and `auto` modes run hooks as trusted workspace config, payloads carry redacted arguments and output, and hook destinations are public-only by default (including redirect hops, with DNS pinning); a local hook receiver needs the operator opt-in `FORGE_HOOK_ALLOW_PRIVATE=1` in the server environment, never a workspace flag. Hook redirects follow at most 5 redirects (6 requests), each hop opens a fresh unpooled pinned connection, and a response body that stalls or fails to decode never discards the received HTTP status. Fetch redirects follow at most 5 redirects (6 requests) and decode at most 3 recognized content-encoding layers.
- **Sandboxed workspace**: project sessions share the registered project folder and scratch sessions use per-session managed directories under the workspaces root; every path is resolved inside the session workspace, and symlink escapes are rejected. Optional bubblewrap namespace isolation with the network off and an unsandboxed setup phase for dependency installs outside plan mode.
- **Projects**: register real folders as projects and start sessions directly inside them (tools, files, snapshots, and bash all use the project folder). Sessions without a project stay in managed scratch workspaces, grouped separately in the sidebar. Deleting a session or unregistering a project never deletes project files; the new-session picker can also delete a project outright, permanently deleting the project and its sessions (records only, files untouched), which is distinct from unregistering. See [Projects](./docs/projects.md).
- **Settings**: the sidebar Settings window covers Providers (BYOK keys, OAuth, connection tests), Models and General defaults for new sessions (default provider, model, and permission mode, persisted server-side), Projects, and a read-only Runtime diagnostics section.
- **Multi-provider with BYOK & OAuth**: 30 provider presets covering major hosted APIs, aggregators, local Ollama/LM Studio/llama.cpp, and custom OpenAI-compatible endpoints. API keys are encrypted with AES-256-GCM before storage; OAuth covers Anthropic (operator client id), OpenRouter, ChatGPT subscription (local loopback), and GitHub Copilot (device flow). Provider menus in the composer, run panel, and Settings defaults show only configured, credential-free, and current providers (the full catalog stays in Settings > Providers), with a filter box on long lists. The NVIDIA NIM preset covers its general chat Free Endpoint models.
- **Cost tracking**: published per-model pricing converted to an estimated USD cost alongside token stats, including whole-request long-context tiers (GPT-6.x past 272k prompt tokens, Haiku 5.5 past 100k, Grok 4.x at 200k prompt tokens and above); `forge.smallModel` routes compaction to a cheaper model.
- **Headless mode**: `bun run exec "prompt"` drives a headless run from scripts.
- **Slash commands**: `/help`, `/compact` (persisted history compaction), `/export`, `/mode`, `/model`, `/provider`, `/abort` and `/init` (generate an AGENTS.md for the workspace) in the composer.
- **Persistent history**: SQLite stores sessions, messages, tool calls, diffs, token usage, todos, permission rules and snapshots. Reload the page and the run is still there.
- **Context compaction**: histories are held to a 160,000-character budget (message content plus tool-call names and arguments). Older messages are summarized, oversized tool results and assistant texts are trimmed with markers, and retained user messages, tool-call arguments, and tool pairs stay intact. If history still cannot fit, the run stops before the model call with an actionable error instead of sending an over-budget request. Manual `/compact` persists the reduction and warns when the result is still over budget. When the summarizer fails or returns no usable text, manual compaction still applies a deterministic fallback note and the UI warns that a fallback was used (`summarySource: 'fallback'`, versus `'model'`). Client-facing compaction summaries are redacted copies.
- **Live UI**: chat timeline, collapsible tool cards with args, output and diffs, inline approvals, question cards, file tree with code preview, todo tracker, run statistics and an interactive context pill with a usage breakdown.
- **Quality gates**: TypeScript strict mode, ESLint 9, Prettier, Vitest with enforced 99% coverage thresholds, Playwright e2e, accessibility checks and visual baselines.

## Quick start

```bash
bun install
bun run dev
```

Open the preview. The server listens on `127.0.0.1:3000`, loopback only, so a plain start is unreachable from other machines. To serve your network, run `bun run start:network` (or `dev:network`) with `FORGE_ACCESS_TOKEN` set. The network command refuses to start without a token, and the token then gates every page and API request.

Every provider is BYOK here: add a key in Settings > Providers or set the provider's documented environment variable (see [Providers, BYOK & OAuth](./docs/providers.md)). Web search uses the configured key for its endpoint. The UI shows a model-health indicator and a red badge if credentials are missing.

## Documentation

Full reference documentation lives in [`docs/`](./docs/README.md):

- [Architecture](./docs/architecture.md): system diagram, agent loop, SSE event protocol, persistence
- [Tools](./docs/tools.md): the 13 tools with arguments, risks and limits
- [Permissions & security](./docs/permissions.md): modes, approval flow, sandboxing, threat model
- [Providers, BYOK & OAuth](./docs/providers.md): provider catalog, encrypted keys, OAuth setup
- [Projects & settings](./docs/projects.md): project folders, scratch sessions, Settings defaults, folder browsing
- [Development](./docs/development.md): testing, coverage policy, e2e, configuration
- [Changelog](./CHANGELOG.md): release history

## Architecture

```
Browser (Next.js App Router)
  ├── chat timeline + composer + tool cards + approvals
  ├── file tree / code preview / todos / run stats
  └── fetch SSE  ──────────────┐
                               ▼
Next.js API routes (port 3000)
  ├── /api/sessions            CRUD + export + rewind
  ├── /api/sessions/:id/messages   POST → SSE stream (queues while a run is active)
  ├── /api/approvals           allow / deny / always allow / comment
  ├── /api/questions           answer an ask_user prompt
  ├── /api/permissions         saved rules (GET / POST / DELETE)
  ├── /api/workspace           file tree + content + trust (GET/POST .../trust)
  ├── /api/providers           catalog, BYOK credentials, OAuth, connection tests
  ├── /api/settings            persisted app defaults (provider, model, mode, last project)
  ├── /api/projects            project folders (CRUD, unregister, purge, folder browsing)
  └── /api/config, /api/health
                               │
                               ▼
lib/agent                        lib/providers
  ├── loop.ts          turn loop      ├── presets.ts        provider catalog
  ├── tool-execution.ts one call      ├── credentials.ts    stored → env → none
  ├── history.ts       transcript     ├── oauth.ts          PKCE flow + refresh
  ├── permissions.ts   decisions      ├── crypto.ts         AES-256-GCM at rest
  ├── compaction.ts    summarization  └── llm-factory.ts    adapter wiring
  ├── prompts.ts       system prompt
  ├── run-registry.ts  runs/waiters
  ├── session-runner.ts provider glue
  └── llm/             shared / openai-compatible / anthropic / other adapters
                               │
                               ▼
lib/tools (13 tools)  ──▶  lib/workspace (path safety)  ──▶  lib/db/ (SQLite repositories)
```

### Agent loop

1. The user message is persisted and added to the in-memory history.
2. The system prompt is rebuilt with the workspace path, git status when available, current todos, permission mode and the tool index.
3. If the history approaches the model context budget, older messages are summarized by the model and replaced with a context note.
4. The model streams text and tool calls. Text is forwarded to the browser immediately.
5. Each tool call is checked against the permission policy. `ask` decisions block on a pending approval in the run registry until the user responds.
6. Tool output is truncated for the model, recorded in SQLite, and fed back as a tool message. Bash also keeps a capped log file on disk.
7. The loop repeats until the model stops calling tools, the turn limit is reached, or the run is aborted.

### Tools

| Tool         | Risk        | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------ | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bash`       | execute     | Run commands with timeouts, output truncation, process-group termination and a capped log file. Dangerous commands are blocked, and secret-shaped output is redacted before storage.                                                                                                                                                                                                                                        |
| `read_file`  | read        | Line-numbered text reads with offset/limit and binary detection.                                                                                                                                                                                                                                                                                                                                                            |
| `write_file` | write       | Create or overwrite files, returning a unified diff.                                                                                                                                                                                                                                                                                                                                                                        |
| `edit_file`  | write       | Exact string replacement with uniqueness checks and a diff.                                                                                                                                                                                                                                                                                                                                                                 |
| `list_dir`   | read        | Directory listing that hides `node_modules`, `.git` and `.next`.                                                                                                                                                                                                                                                                                                                                                            |
| `glob`       | read        | Fast-glob file discovery.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `grep`       | read        | Regex search with file/line results, glob filters and binary skipping.                                                                                                                                                                                                                                                                                                                                                      |
| `web_search` | network     | Search the web through the bundled search endpoint using your configured provider key.                                                                                                                                                                                                                                                                                                                                      |
| `fetch_url`  | network     | Read a public page as text; private and locally resolving addresses are blocked, connections dial only validated addresses, and response content types are normalized (parameters stripped, case folded) and matched against supported media types (`text/*` with a subtype, `application/xhtml+xml`, `application/json`, `application/json-patch+json`, `application/xml`, `application/xml-dtd`) before the body is read. |
| `todo_write` | interactive | Replace the session checklist, shown live in the UI.                                                                                                                                                                                                                                                                                                                                                                        |
| `ask_user`   | interactive | Pause the run until the user answers a question or picks an option.                                                                                                                                                                                                                                                                                                                                                         |
| `subagent`   | execute     | Run a nested agent with its own context for an isolated subtask; `background: true` runs it detached and delivers the result as a message.                                                                                                                                                                                                                                                                                  |

### Permission modes

| Mode      | Reads | Writes / shell    | Network | Ask user |
| --------- | ----- | ----------------- | ------- | -------- |
| `auto`    | allow | allow             | allow   | allow    |
| `default` | allow | approval required | allow   | allow    |
| `plan`    | allow | denied            | allow   | allow    |

"Always allow and remember" saves a permission rule (command prefix for bash, parent directory for writes, host for fetch_url) scoped to the current workspace (ask and deny rules still win over it), and the card confirms the saved rule (or warns when the save failed). Approval and question resolution requires the session id, the provider call id, and the server-minted `interactionId` shown on the pending card, so a reused call id can never resolve the wrong interaction. Rules can also come from a `forge.json` in the workspace root; see [permissions](./docs/permissions.md). Approval cards accept an optional comment: a denial comment becomes the reason the model reads, an approval comment is attached to the conversation as a note.

Mode changes on an existing session persist immediately while idle (the composer selector and `/mode` await the PATCH, and a failed PATCH restores the confirmed mode with an error toast). A run start waits for any pending mode change, and an explicit mode PATCH during an active run is rejected with 409 in the same process. Session timestamps advance monotonically on every write, so delayed responses cannot move the displayed mode backwards. TopBar and composer always show the same allowed-mode-clamped value.

### forge.json

A `forge.json` at the workspace root configures a session's project:

```json
{
  "permissions": {
    "allow": ["bash(git *)"],
    "ask": ["bash(deploy *)"],
    "deny": ["bash(bun publish*)"]
  },
  "smallModel": "gpt-6-luna",
  "hooks": {
    "preToolUse": ["http://localhost:9000/hooks/guard"],
    "postToolUse": [],
    "runEnd": []
  },
  "mcpServers": {
    "docs": { "command": "node", "args": ["mcp-docs-server.mjs"] }
  },
  "sandbox": {
    "mode": "namespace",
    "network": false,
    "setup": ["bun install"]
  }
}
```

- **permissions**: allow/ask/deny rules evaluated before the mode logic; deny always wins, then the plan gate, then ask rules (which force approval and always beat allow), then allow rules. In an untrusted workspace (workspace panel toggle, captured at run start) `forge.json` setup commands, MCP servers, and HTTP hooks are skipped and its allow rules are ignored, while deny and ask still apply; saved rules and approvals stay effective.
- **smallModel**: cheaper model for compaction summaries. It must be a model served by the session's selected provider, because summaries run on that provider's client.
- **hooks**: HTTP hooks fired around tool calls and runs (5s timeout). A `preToolUse` hook blocks the call when it answers non-2xx or `{"decision":"deny","reason":"..."}`. Hooks are trusted workspace config in `default` and `auto` modes in a trusted workspace and are skipped in plan mode; an untrusted workspace skips hooks, setup commands, and MCP servers in every mode. Payloads carry redacted arguments and output.
- **mcpServers**: stdio MCP servers whose tools join the registry as `mcp_<server>_<tool>` with a conservative write risk.
- **sandbox**: `namespace` mode runs bash under bubblewrap (filesystem read-only except the workspace, network off unless `network: true`); `setup` commands run unsandboxed with network before the loop, the Codex-style install-then-lock-down pattern. When bubblewrap is unavailable the command runs with the software sandbox and the output says so.

Invalid or unreadable `forge.json` files never break a run: schema and read problems surface as a config warning toast and the run continues with defaults.

### Custom agents

Drop agent definitions next to `forge.json`:

```
workspaces/<session>/.forge/agents/reviewer.md
```

```markdown
---
description: Reviews diffs for correctness and style
tools: read_file, grep, bash
maxTurns: 6
model: glm-5.3-flash
---

Review changed files for edge cases and error handling.
```

The system prompt lists every valid agent; the model delegates with `subagent({ "agent": "reviewer", ... })`. Invalid files surface as a config warning and are skipped. See [tools](./docs/tools.md#custom-agents).

### Runtime skills

Drop skill definitions in the session workspace:

```
workspaces/<session>/.forge/skills/release-check/SKILL.md
```

```markdown
---
name: Release Check
description: Verifies a release before tagging
---

Run the test suite, then check every changelog entry.
Supporting templates live beside this file in references/.
```

The directory name is the skill id and must match `^[a-z0-9][a-z0-9-]{0,63}$`. The `description` frontmatter field is required (capped at 500 characters), `name` is an optional display label capped at 100 characters that falls back to the id, and the Markdown body is the instructions. At most 50 skills load per run and each `SKILL.md` is capped at 32KB; invalid entries are skipped with a config warning, and discovery failures other than a missing skills directory (an unreadable `.forge` or skills root, an unresolvable path) are reported the same way instead of looking like an empty skills directory. Skills load in plan mode too, since loading one is read-only.

The system prompt lists only each skill id, label, and description. When a task matches, the model calls `skill({ "name": "release-check" })`, which returns the full body, the skill base directory, and up to 10 supporting file paths (regular files inside the skill directory, sorted; contents are never read at load or tool time, so the model opens a specific file with `read_file` when needed). Reads are descriptor-bound: `SKILL.md` and directories are opened with no-follow semantics and verified by device/inode identity and the opened descriptor's own path, so swapping a skill file or directory for an outside symlink between validation and reading loads no outside content. Skill loading requires readable `/proc/self/fd` (Linux): on macOS and Windows, where it is unreadable, skills are rejected with a config warning and are not loaded via path-only re-resolution, while other tools and the UI are unaffected. Symlinked skill directories, symlinked `SKILL.md` files, and supporting-file symlinks are rejected or skipped, and skill output passes through the same redaction as other tool results. The supporting-file walk is budgeted (at most 500 entries visited per skill and 100 per directory, exported as `MAX_SKILL_WALK_ENTRIES` and `MAX_SKILL_WALK_PER_DIR`); exceeding the budget truncates the listing with a config warning in every permission mode, while the usual 10-file result cap alone is not an error. Subagents receive the run's skill snapshot unless a custom agent's `tools` list excludes the `skill` tool. See [tools](./docs/tools.md#runtime-skills).

### Instruction files and path-scoped rules

Instruction context loads once per run in a fixed precedence order, lowest to highest: global user instructions, root project instructions, nested directory instructions (deeper directories override shallower ones), matching path-scoped rules (filename order, later matching rules win on conflict), then `LESSONS.md`. The root file is unchanged (first non-empty `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`, capped at 16 KiB).

The global file is one user-level file: `FORGE_GLOBAL_INSTRUCTIONS` when set (relative to the working directory, leading `~/` expanded against home), else `<XDG_CONFIG_HOME>/forge/AGENTS.md` for an absolute XDG_CONFIG_HOME, else `<home>/.config/forge/AGENTS.md`. It is capped at 8 KiB, a missing or empty file is silent, and a final symlink may be followed because the path is user-owned configuration.

Nested instructions are discovered recursively in sorted order (first non-empty regular `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` per directory wins, scoped to that directory), never following directory symlinks, rechecking realpath containment immediately before each read and binding the opened file to its expected canonical path (exact descriptor link through readable `/proc/self/fd`, failing closed as unverified without it) so a directory swapped for a symlink after listing or right before the open cannot load outside content, and skipping `.git`, `node_modules`, `.next`, `.forge`, `coverage`, `dist`, `build`, `test-results`, `playwright-report`, `.turbo`, `.cache`, `out`, `target`, and `vendor`. Discovery stops at depth 8, 2000 directories, and 5000 entries with a diagnostic instead of a silent empty result, reading each directory through a handle capped at the remaining entry budget plus one probe and closed on every exit, with each directory validated before any entry is read (exact descriptor link through readable `/proc/self/fd`, failing closed as unverified without it) so a failed directory yields only a generic resolves-outside diagnostic and no entry names from it; at most 20 nested files load, each capped at 8 KiB, with accepted content capped at 32 KiB total (the crossing file is truncated with a diagnostic).

Path-scoped rules live in `.forge/rules/<name>.md`:

```markdown
---
description: TypeScript strictness rules
paths:
  - src/**/*.ts
---

Prefer explicit return types on exported functions.
```

The filename stem must match `^[a-z0-9][a-z0-9-]{0,63}$`, the complete file including frontmatter is capped at 8 KiB, `description` is required (capped at 500 characters), `paths` is a required list of 1 to 20 relative POSIX globs (at most 200 characters each; no absolute paths, backslashes, empty segments, or `.`/`..` segments), and the body must be non-empty. At most 20 rules load from at most 200 entries (the rules directory is enumerated through a handle capped at that budget plus one probe entry and closed on every exit, and only the first 200 collected entries are processed), accepted bodies share a 32 KiB budget and the total rendered rule prompt (headings, descriptions, path lists, truncation notes, bodies, and separators) is capped at 64 KiB of characters, with the crossing rule truncated to fit or dropped with a diagnostic, loader errors are capped at 20 with a summary line, and invalid files are skipped with a config warning in every mode. Symlinked `.forge`/`rules` components and rule files are rejected, rule reads recheck realpath containment before reading, and each opened rule file is bound to its expected canonical path (exact descriptor link through readable `/proc/self/fd`, failing closed as unverified without it), and the rules directory itself is validated the same way before any entry is read so a swapped directory yields only a generic resolves-outside diagnostic with no outside entry names. Rules are model-facing prompt guidance scoped by their declared globs; Forge does not filter or enforce rules at tool-execution time. Nested and rule discovery require readable `/proc/self/fd` (Linux) and fail closed with a config warning on macOS and Windows, matching runtime skills and custom commands; global and root instruction loading stay platform-independent. The workspace panel badge lists every currently discovered instruction file, global, root, nested, and rules included; instruction context itself is captured when a run starts. See [tools](./docs/tools.md#instruction-files).

### Custom slash commands

Drop prompt templates in the session workspace:

```
workspaces/<session>/.forge/commands/deploy.md
```

```markdown
---
description: Deploy the app to an environment
argument-hint: <env>
---

Deploy $ARGUMENTS to production, then run the smoke checks.
```

The filename stem (the name without the `.md` extension) is the command name and must match `^[a-z0-9][a-z0-9-]{0,63}$`. The `description` frontmatter field is required (capped at 500 characters), `argument-hint` is optional (capped at 100 characters), and the body is the prompt template. At most 50 commands load and the complete file including frontmatter is capped at 32 KiB; discovery visits at most 500 directory entries (`MAX_COMMAND_DISCOVERY_ENTRIES`) then stops with a truncation diagnostic, and loader errors are capped at 20 (`MAX_COMMAND_DIAGNOSTICS`) with further problems collapsed into one summary. Invalid files are skipped with a config warning in every permission mode, a missing commands directory is silent, and built-in commands always win on name collision. Custom commands appear in the composer palette and `/help` for the active session's workspace. Invoking `/deploy staging` replaces every literal `$ARGUMENTS` with the raw arguments typed after the name (inner spacing and newlines preserved); without a placeholder the arguments are appended after a blank line, other `$` tokens stay untouched, and there is no `$1` substitution. The expanded prompt sends through the normal message path, including as steering text while a run is active. `/abort` remains available while an expansion is pending and cancels it, so the delayed prompt never sends after a stop. Templates are re-read and re-validated at invoke time, so a changed or deleted command fails with a clean toast (and the typed draft is restored) instead of sending stale content, and the expanded prompt is capped at 100,000 characters like a normal message. Reads are descriptor-bound like skills (no symlinked components or files, no-follow opens verified by device/inode identity and exact descriptor-link equality), and the commands directory itself is opened, verified by device/inode plus exact descriptor link, and enumerated through that pinned descriptor (closed on every exit, failing closed without readable procfs), so a swapped commands directory cannot leak outside filenames. Custom command loading requires readable `/proc/self/fd` (Linux): on macOS and Windows commands are rejected with a config warning and are not loaded via path-only re-resolution, while built-in commands and the rest of the UI are unaffected. See [tools](./docs/tools.md#custom-slash-commands).

### Rewind and steering

Every user message has a hover **rewind** menu: restore workspace files only (the transcript stays), drop later messages (the selected message stays), or both. Snapshots capture the workspace state before each mutating tool call and keep the newest 100 per session. File rewind refuses while another session is running in the same, parent, or child workspace folder, and snapshots captured in a different folder refuse to restore into the current one.

While a run is active the composer stays available. Press **Steer** (or Enter) to queue a message; the agent receives it at the next turn boundary. `subagent` calls with `"background": true` return immediately (up to 3 concurrent) and deliver their results as messages.

## API

| Method   | Route                                  | Description                                                                                                                                                                                                                                |
| -------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET`    | `/api/sessions`                        | List sessions with stats.                                                                                                                                                                                                                  |
| `POST`   | `/api/sessions`                        | Create a session.                                                                                                                                                                                                                          |
| `GET`    | `/api/sessions/:id`                    | Session detail, messages and tool calls.                                                                                                                                                                                                   |
| `PATCH`  | `/api/sessions/:id`                    | Rename, change model, mode or system prompt. An explicit `permissionMode` PATCH returns 409 while a run is active in the same process.                                                                                                     |
| `DELETE` | `/api/sessions/:id`                    | Delete the session and its workspace. Returns 409 while a run is still active or stopping on this instance, preserving both.                                                                                                               |
| `POST`   | `/api/sessions/:id/messages`           | Start a run; returns an SSE stream. Queues while a run is active (steering).                                                                                                                                                               |
| `POST`   | `/api/sessions/:id/abort`              | Abort the active run.                                                                                                                                                                                                                      |
| `POST`   | `/api/sessions/:id/rewind`             | `messageId` plus mode `code`, `conversation`, or `both`.                                                                                                                                                                                   |
| `POST`   | `/api/sessions/:id/compact`            | Summarize and drop older messages now; the summary persists in the store                                                                                                                                                                   |
| `GET`    | `/api/sessions/:id/export`             | Download the transcript as Markdown, or `?format=json` for a re-importable payload.                                                                                                                                                        |
| `POST`   | `/api/sessions/import`                 | Restore a session from the JSON export; validates every field and regenerates ids.                                                                                                                                                         |
| `POST`   | `/api/approvals`                       | `{ sessionId, callId, interactionId, decision, always?, comment? }`; `always` saves a rule and the response reports `ruleSaved`, `ruleActive` (whether the saved rule applies under current workspace trust), and the redacted `savedRule` |
| `POST`   | `/api/questions`                       | `{ sessionId, callId, interactionId, answer, optionId? }` (option selections send `optionId`, free-text answers omit it)                                                                                                                   |
| `GET`    | `/api/permissions?sessionId=`          | Saved permission rules (with sessionId: global plus that session's workspace and session rules).                                                                                                                                           |
| `POST`   | `/api/permissions`                     | `{ tool, pattern?, effect: allow\|ask\|deny, scope?: global\|workspace\|session }` (workspace/session require sessionId; the workspace path resolves server-side)                                                                          |
| `DELETE` | `/api/permissions?id=`                 | Remove a saved rule.                                                                                                                                                                                                                       |
| `GET`    | `/api/workspace?sessionId=`            | Workspace file tree plus instruction summary and trust.                                                                                                                                                                                    |
| `GET`    | `/api/workspace/trust?sessionId=`      | Trust decision plus current workspace for the session's folder.                                                                                                                                                                            |
| `POST`   | `/api/workspace/trust`                 | `{ sessionId, trusted, workspace }` sets trust for the displayed workspace (409 `workspace-changed` when the session folder moved since load; applies to new runs).                                                                        |
| `GET`    | `/api/workspace/file?sessionId=&path=` | File content for preview.                                                                                                                                                                                                                  |
| `GET`    | `/api/config`                          | Models, modes and model health.                                                                                                                                                                                                            |
| `GET`    | `/api/health`                          | Self-hosting probe: database, LLM credential config, stranded credential count, gate and secret booleans, schema versions, sweeper, timestamp.                                                                                             |

## Development

```bash
bun run dev          # Next.js dev server on 127.0.0.1:3000 (loopback only)
bun run dev:network  # All interfaces; requires FORGE_ACCESS_TOKEN
bun run build        # Production build
bun run start        # Production server on 127.0.0.1:3000
bun run start:network # All interfaces; requires FORGE_ACCESS_TOKEN
bun run doctor       # Environment checkup: toolchain, deps, browsers, config, gate, database
bun run credentials:rotate # Re-seal credentials under a new FORGE_SECRET_KEY
bun run typecheck    # tsc --noEmit (strict)
bun run lint         # ESLint 9 flat config
bun run format       # Prettier
bun run format:check # Prettier check
bun run test         # Vitest unit + integration tests
bun run test:coverage
bun run e2e          # Playwright (fresh managed server; PLAYWRIGHT_REUSE_SERVER=1 reuses port 3000)
bun run exec         # Headless run: bun run exec -- "prompt" [--session ID] [--mode auto]
bun run verify       # architecture guard + typecheck + lint + format + tests
bun run check        # golden gate: verify + build
```

`bun run test` runs Vitest with coverage and enforces the thresholds from `vitest.config.mts` (99% statements, branches, functions, and lines on `lib/`). The test command fails when a threshold is missed. The suite covers file tools (including symlink escapes and binary files), bash (timeouts, aborts, truncation, blocked commands, sandbox wrapping), glob/grep, permission matrices, history compaction, the full agent loop (tools, approvals with comments, questions, todos, subagents, background tasks, steering, snapshots, cost, hooks, turn limits), the MCP stdio client against a real child-process server, the LLM adapters (SSE parsing, retries, aborts), the provider credential chain and OAuth, the SQLite store (including snapshot and rewind queries), and the web tools with mocked network transports.

Playwright expects Chromium. If the bundled browser revision is unavailable, point `PLAYWRIGHT_EXECUTABLE_PATH` at an existing Chromium binary.

## Configuration

| Variable                                                                         | Default              | Description                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HARNESS_DATA`                                                                   | `./data`             | SQLite database and capped bash logs.                                                                                                                                                                       |
| `HARNESS_DB`                                                                     | `./data/harness.db`  | SQLite path.                                                                                                                                                                                                |
| `HARNESS_WORKSPACES`                                                             | `./workspaces`       | One subdirectory per session.                                                                                                                                                                               |
| `HARNESS_MODELS`                                                                 | `gpt-6.2-sol`        | Comma-separated model choices in the UI.                                                                                                                                                                    |
| `HARNESS_MODEL`                                                                  | first model          | Default model for new sessions.                                                                                                                                                                             |
| `HARNESS_THINKING`                                                               | `disabled`           | Set to `enabled` to request extended thinking from providers that support it.                                                                                                                               |
| `FORGE_SECRET_KEY`                                                               | generated            | Master secret for credential encryption.                                                                                                                                                                    |
| `FORGE_ACCESS_TOKEN`                                                             | -                    | Enables the sign-in gate for pages and API requests.                                                                                                                                                        |
| `FORGE_PREVIOUS_SECRET_KEY`                                                      | -                    | Previous secret used by credential rotation to open current rows.                                                                                                                                           |
| `FORGE_TRUST_PROXY`                                                              | off                  | Trust `X-Forwarded-*` headers: segments login budgets per client and honors forwarded host/proto for the same-origin check and OAuth redirect_uris. Keep off unless a reverse proxy overwrites the headers. |
| `FORGE_OLLAMA_BASE_URL`                                                          | `127.0.0.1:11434/v1` | Ollama endpoint.                                                                                                                                                                                            |
| `FORGE_CUSTOM_BASE_URL`                                                          | `127.0.0.1:8000/v1`  | Custom OpenAI-compatible endpoint.                                                                                                                                                                          |
| `FORGE_CUSTOM_MODELS`                                                            | `qwen4`              | Comma-separated models for the custom endpoint.                                                                                                                                                             |
| `FORGE_<ID>_BASE_URL`                                                            | -                    | Regional endpoint or proxy for any provider.                                                                                                                                                                |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, ... | -                    | Provider-specific environment fallbacks. See [docs/providers.md](./docs/providers.md).                                                                                                                      |

## Security notes

- File tools resolve every path inside the session workspace and reject `..` and symlink escapes.
- Bash, setup commands, MCP servers, and git metadata reads share one minimal child environment (`lib/child-environment.ts`): no inherited API keys or host secrets, and Forge does not inject `NODE_ENV` into them (commands and explicit MCP server config can still set it). The bubblewrap availability probe is an internal check, not a command environment. Bash runs as a non-login shell, so profile files under `HOME` cannot reintroduce excluded variables. Bash also runs in a process group with a timeout and output caps. Commands matching dangerous patterns, including reads of common credential files, disk formatting, block-device writes, and fork bombs are blocked. With `forge.json` `sandbox.mode: "namespace"` bash also runs under bubblewrap with the network off; on hosts without user namespaces the run continues with the software sandbox and an explicit warning.
- Git metadata reads run with the same minimal environment, so host `GIT_DIR`, `GIT_WORK_TREE`, and `XDG_CONFIG_HOME` are not forwarded. Normal parent-directory repository discovery still applies, so a workspace inside another repository (including the default `workspaces/` layout inside the Forge repo) reports that repository.
- Web fetch rejects localhost, private ranges, link-local metadata addresses, and hostnames that resolve to private addresses. It also re-checks redirects (at most 5 redirects, 6 requests), pins each connection to the validated addresses, and caps response size, time, and recognized content-encoding layers (at most 3).
- On Vercel the same build runs in an ephemeral hybrid mode: storage under `/tmp`, auto permission mode only, and data lost when the instance recycles. See the deployment section in `docs/development.md`.
- Approval prompts are per-call and visible in the transcript. The harness never auto-approves writes or shell commands in `default` mode.
- Sessions are isolated by workspace. This is still a local development tool, so do not expose it to untrusted users without authentication and stronger sandboxing, for example a container per session. The default `dev`/`start` commands bind loopback only; `start:network`/`dev:network` are the explicit all-interfaces modes and refuse to start without `FORGE_ACCESS_TOKEN`, which enables the sign-in gate (`proxy.ts` plus `/login`).

- Stored message bodies redact on read copies and provider history rebuilds (stored rows stay raw). Complete URL userinfo passwords mask everywhere, including exempt ordinary `read_file` content on copies. An opt-in incomplete-credential tail guard runs only at assistant boundaries (normal and aborted assistant output, assistant and context-summary read copies and history, sliced summaries, and the client assistant-end and terminal flush), never inside the standard redactor, so internal URLs such as `http://redis:6379` stay readable elsewhere. The browser backstop withholds streamed text deltas until the whole message is sanitized and preserves structural ids byte-for-byte; it cannot mask plain configured secrets because the browser has no secret list, and provider-originated ids are trusted protocol identifiers.
- Reloading, closing the tab, or switching sessions does not stop a claimed local run: it keeps running (and consuming tokens) until it finishes, is stopped, or is deleted. Pending approvals and questions rehydrate on reload and switch-back. Delete returns 409 while the run is still active or stopping on the handling instance. On Vercel these guarantees are instance-local, and request cancellation (`supportsCancellation`) must stay disabled or the platform can terminate the function on disconnect.

## Project layout

```
app/                 Next.js routes, API handlers and global styles
proxy.ts             Request gate. With FORGE_ACCESS_TOKEN set it requires sign-in or Bearer auth; without it only loopback hosts pass
components/          Chat UI, tool cards, approvals, settings window, workspace panel
lib/agent/           Agent loop, tool execution, permissions, compaction, LLM adapters
lib/providers/       Provider registry, BYOK credentials, OAuth, encryption
lib/tools/           Tool definitions and implementations
lib/client/          Browser API and SSE helpers
lib/db/              SQLite store: schema, mappers, repositories, facade
lib/workspace.ts     Workspace creation, path safety and file tree
docs/                Reference documentation (see Documentation above)
tests/               Vitest unit and integration tests
e2e/                 Playwright end-to-end tests
```
