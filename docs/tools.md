# Tools

The registry in `lib/tools/registry.ts` exposes the 13 built-in tools plus any MCP tools registered from `forge.json` for the run. Every tool declares a JSON schema, a risk class (`read`, `write`, `execute`, `network`, `interactive`) and an implementation that receives a `ToolContext` with the session workspace, abort signal, todo and ask-user callbacks, redaction secrets, an optional store, and an emit function for progress events.

All file tools accept `path` (plus the snake_case aliases `file_path`, `old_string`/`new_string` for model convenience) and resolve paths against the session workspace. Escapes are rejected; see [permissions & security](./permissions.md).

## Catalog

| Tool         | Risk          | Arguments                                                           | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------ | ------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bash`       | `execute`     | `command`, optional `timeoutMs`                                     | Runs in a process group with a timeout (default 120s), output caps and a capped log file on disk. Dangerous commands are blocked; env is minimal by design.                                                                                                                                                                                                                                                                                                                                                                                              |
| `read_file`  | `read`        | `path`, optional `offset`, `limit`                                  | Line-numbered text read with binary detection. Large files are capped. Credential-shaped files are redacted like other tool output.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `write_file` | `write`       | `path`, `content`                                                   | Creates or overwrites a file and returns a unified diff. Parent directories are created.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `edit_file`  | `write`       | `path`, `oldString`, `newString`, optional `replaceAll`             | Exact string replacement. Fails unless the match is unique (unless `replaceAll`), and an empty `oldString` is rejected. Returns a diff.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `list_dir`   | `read`        | `path` (defaults to the workspace root)                             | Directory listing that hides `node_modules`, `.git` and `.next`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `glob`       | `read`        | `pattern`, optional `path`                                          | Fast-glob discovery relative to the workspace.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `grep`       | `read`        | `pattern`, optional `path`, `glob`, `ignoreCase`                    | Regex search returning `file:line` matches; skips binaries.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `web_search` | `network`     | `query`, optional `maxResults`                                      | Search through the Z.AI search API using the configured Z.AI provider key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `fetch_url`  | `network`     | `url`                                                               | Reads a public page as text. Local, private, locally resolving and link-local addresses are refused, redirects are re-checked, connections dial only the validated public addresses, and bodies are capped. The response content type is normalized first (parameters stripped, case folded) and must match a supported media type (`text/*` with a nonempty subtype, `application/xhtml+xml`, `application/json`, `application/json-patch+json`, `application/xml`, or `application/xml-dtd`); lookalike types such as `application/jsonp` are refused. |
| `todo_write` | `interactive` | `todos: [{ id, content, status }]`                                  | Replaces the session checklist; the UI tracks it live. Statuses: `pending`, `in_progress`, `completed`.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ask_user`   | `interactive` | `question`, optional `options`                                      | Pauses the run until the user answers (free text or one of the options). Each option is capped at 8,000 chars at creation (over-long options fail as tool input errors). The answer is fed back as a tool result.                                                                                                                                                                                                                                                                                                                                        |
| `subagent`   | `execute`     | `description`, `prompt`, optional `agent`, `maxTurns`, `background` | Spawns a nested agent with its own context and a restricted tool set (no `subagent`, no `ask_user`). Pass `agent` to delegate to a custom agent from `.forge/agents/`. Progress arrives as `subagent_log` events. With `background: true` the call returns immediately (max 3 concurrent) and the result is injected as a `[Background subagent completed]` message at the next turn boundary.                                                                                                                                                           |
| `skill`      | `read`        | `name`                                                              | Loads a runtime workspace skill from `.forge/skills/<id>/` by id. Returns the skill body, its base directory, and up to 10 supporting file paths (regular files only, sorted; contents are never read). Unknown ids are rejected with the available ids.                                                                                                                                                                                                                                                                                                 |

## MCP tools

When `forge.json` declares `mcpServers`, Forge connects to each enabled stdio server at run start (initialize handshake, `tools/list`) and registers its tools as `mcp_<server>_<tool>` with a conservative `write` risk, so default mode prompts before calling them. Tool calls and results flow through the same SSE events and `tool_calls` table as built-in tools; the server processes are killed when the run ends. A server that fails to start is skipped with a warning instead of failing the run.

## Custom agents

A project can define specialized subagents in `.forge/agents/<name>.md`, Markdown files with YAML frontmatter, the same shape Claude Code and opencode use:

```markdown
---
description: Reviews diffs for correctness and style
tools: read_file, grep, bash
maxTurns: 6
model: glm-4-flash # optional cheaper model for this agent
---

Review changed files for edge cases, error handling and test coverage.
Report findings as a numbered list ordered by severity.
```

- `description` is required. It is what the main agent sees when deciding whom to delegate to.
- `tools` (optional) restricts the subagent to those tools; MCP tools are available when named. Without it the agent gets the default subagent tool set.
- `maxTurns` (optional, 1-20) overrides the default turn budget of 8.
- The Markdown body becomes the agent's system instructions (capped at 16KB).

Agents are loaded once per run; invalid files surface as `config_warning` events and are skipped. The system prompt lists the available agents under "Custom agents", and the `subagent` tool accepts their names. An unknown name is rejected with the list of valid ones. The approval and permission pipeline applies to custom agents exactly as it does to the main loop.

## Runtime skills

A project can define reusable instruction bundles in `.forge/skills/<skill-id>/SKILL.md` inside the session workspace:

```markdown
---
name: Release Check
description: Verifies a release before tagging
---

Run the test suite, then check every changelog entry.
Templates this skill needs live beside this file.
```

- The directory name is the skill id and must match `^[a-z0-9][a-z0-9-]{0,63}$`.
- `description` is required. It is what the main agent and the system prompt see when deciding whether a task matches (capped at 500 characters). `name` is an optional display label capped at 100 characters and falls back to the id. The Markdown body is the instructions and must be non-empty.
- Caps: at most 50 skills load per run, and each `SKILL.md` is capped at 32KB. The supporting-file walk visits at most `MAX_SKILL_WALK_ENTRIES` (500) entries per skill and `MAX_SKILL_WALK_PER_DIR` (100) entries in any single directory, retaining only the sorted top 10 paths as it goes; exceeding a traversal budget truncates the listing and reports a `config_warning` error for that skill in every permission mode, including `plan`. Returning fewer than the full tree because of the 10-file cap is normal and is not an error. Skills are loaded once per run in every permission mode, including `plan`, because the `skill` tool is read-only.

Disclosure is progressive. The system prompt lists only each skill id, optional label, and description under "Skills"; neither the body nor supporting file contents ever enter the prompt. When a task matches, the model calls the `skill` tool with the id, which returns the full body, the skill base directory, and the supporting file paths. Supporting files are the regular files inside the skill directory (found recursively, at most 10, sorted, relative POSIX paths). Their contents are not read at load time or by the skill tool: the model opens a specific supporting file with `read_file` when the body tells it to. The skill tool is not redaction-exempt, so a configured secret inside a skill body is masked in tool results, history, and stored output like any other tool output.

Security rules mirror the rest of the workspace boundary and are descriptor-bound rather than path-bound. `.forge`, the skills directory, each skill directory, and `SKILL.md` must not be symlinks, and `SKILL.md` must be a regular file read under a hard byte cap, so a FIFO or an escaping symlink is rejected instead of being followed or blocking the load. The file and every directory in the supporting walk are opened with no-follow semantics and verified against the opened descriptor (device/inode identity with the pre-open stat, plus the descriptor link must name the expected path inside the skill directory), and directory iteration itself reads from pinned directory descriptors opened through `/proc/self/fd`. Swapping `SKILL.md`, a skill directory, or a supporting directory for an outside symlink between validation and use therefore loads and lists no outside content; the affected skill or subtree is skipped with a loader error. Supporting-file symlinks and non-regular files are skipped and never listed, and a supporting file is listed only after its own descriptor verifies. Platform limitation: runtime skill loading and descriptor-pinned traversal require readable `/proc/self/fd` (Linux). On hosts without it (macOS and Windows), skills are rejected with a loader/config warning (`requires readable /proc/self/fd ...`) and are not loaded via path-only re-resolution; workspace preview continues to fail closed there, and other tools/UI are unaffected. Invalid entries (bad id, missing or malformed frontmatter, missing description, empty body, over the size cap) are skipped and reported as `config_warning` events alongside `forge.json` and custom agent errors. Discovery failures are reported the same way: only a missing skills directory is silent, while an unreadable `.forge` or skills root and unresolvable realpaths surface as errors with the relative path instead of masquerading as an empty skills directory. Subagents receive the same per-run skill snapshot unless a custom agent's `tools` list excludes the `skill` tool.

## Custom slash commands

A project can define reusable prompt templates in `.forge/commands/<name>.md` inside the session workspace:

```markdown
---
description: Deploy the app to an environment
argument-hint: <env>
---

Deploy $ARGUMENTS to production, then run the smoke checks.
```

- The filename stem (the name without the `.md` extension) is the command name and must match `^[a-z0-9][a-z0-9-]{0,63}$`. `description` is required and capped at 500 characters; `argument-hint` is optional and capped at 100 characters. The Markdown body is the prompt template and must be non-empty. Caps: at most 50 commands load, the complete file including frontmatter is capped at 32 KiB, discovery visits at most 500 directory entries (`MAX_COMMAND_DISCOVERY_ENTRIES`), valid or not, then stops with a truncation diagnostic, and loader errors are capped at 20 (`MAX_COMMAND_DIAGNOSTICS`) with further problems collapsed into one omitted-summary line.
- Invalid files (bad name, missing or malformed frontmatter, missing description, empty body, over the size cap) are skipped and reported as `config_warning` events in session runs in every permission mode, alongside `forge.json`, custom agent, and skill errors. A missing `.forge/commands` directory is silent; unreadable or unresolvable discovery paths are reported the same way as skills. Built-in slash commands always win on name collision: a custom file named like a built-in is skipped with a diagnostic and never shadows it.
- Expansion: invoking `/name args...` replaces every literal `$ARGUMENTS` in the template with the raw argument string typed after the command name (the separating whitespace run is trimmed; inner spacing and newlines are preserved). With no arguments the placeholder expands to the empty string. When the template has no placeholder and arguments were supplied, the arguments are appended after a blank line so they are never dropped. Other `$` tokens (such as `$5` or `$HOME`) stay untouched, and there is no positional `$1` substitution. The expanded prompt is capped at the same 100,000 characters as a normal message, computed before anything is built, so a template repeating `$ARGUMENTS` many times cannot amplify into an oversized prompt; past the cap the invocation is refused with a 413 and nothing is sent.
- Palette and help: custom commands for the active session's workspace are listed in the composer slash palette and `/help` alongside the built-ins, with their description and argument hint. Typing an exact `/name` and pressing Enter executes it. Custom commands require a session; they are fetched per session and cleared on switch, so one workspace's commands never leak into another. While a run is active, an invocation expands and sends like any typed message, which queues it as steering text at the next turn boundary. `/abort` remains available while an expansion is pending and cancels it (the cancelled draft restores; other submissions stay blocked until the expansion settles). Attachments stay attached, since slash sends are text-only. The template is re-read and re-validated server-side at invoke time: if it was edited away, invalidated, or deleted since the palette loaded, the invocation fails with a clean toast and nothing is sent. Unknown names still show the unknown-command toast, and `/init` is unchanged.
- Security rules mirror runtime skills and are descriptor-bound. `.forge`, `.forge/commands`, and command files must not be symlinks; command files must be regular files opened with no-follow and nonblocking semantics and verified by device/inode identity plus exact descriptor-link equality under a hard byte cap, so a FIFO cannot block loading and a swapped file loads no outside content. The commands directory itself is opened the same way and verified before enumeration (device/inode identity against the pre-open stat, descriptor link exactly the verified real root, failing closed without readable procfs); entries are read through that pinned directory descriptor, which is closed on every exit, so swapping `.forge/commands` after verification cannot enumerate an outside directory's filenames. Platform limitation: custom command loading requires readable `/proc/self/fd` (Linux), matching skills. On hosts without it (macOS and Windows), commands are rejected with a loader/config warning and are not loaded via path-only re-resolution; built-in commands, workspace preview's fail-closed behavior, and the rest of the UI are unaffected.

## Image attachments

The composer accepts pasted, dropped or attached images (png, jpeg, webp, gif; up to 4 per message, each under ~2.5 MB). They are validated server-side (`lib/agent/images.ts`) and stored on the message. Endpoints that accept images receive them as vision input (OpenAI-compatible `image_url` parts, Anthropic base64 blocks). The Z.AI endpoint is text-only, so its adapter replaces attachments with an explicit note. Images ride along on a fresh run only, and steering messages stay text-only.

## Risk classes and defaults

| Risk          | `auto` | `default`         | `plan` |
| ------------- | ------ | ----------------- | ------ |
| `read`        | allow  | allow             | allow  |
| `interactive` | allow  | allow             | allow  |
| `network`     | allow  | allow             | allow  |
| `write`       | allow  | approval required | denied |
| `execute`     | allow  | approval required | denied |

"Always allow and remember" saves a permission rule that persists across runs (command prefix for bash, parent directory for writes, host for fetch_url). Bash also classifies read-only commands per call, so `ls`, `cat`, `grep` and `git status` (and fully read-only compounds like `ls && git status`) run without approval in default mode. Details, the exact decision order and the rule syntax live in [permissions](./permissions.md).

## Tool result shape

Every tool returns a result persisted in `tool_calls`:

- `status`: `success`, `error`, `denied` or `interrupted`.
- `output`: text shown to the model (truncated to the model budget) and rendered in the UI.
- `data`: structured extras; file tools carry the unified diff here, bash carries exit code and truncation info.
- `durationMs`: wall-clock duration when it can be measured.

## Adding a tool

1. Implement it in `lib/tools/<name>.ts` with the shared argument normalisation and workspace path safety.
2. Register it in `lib/tools/registry.ts` with name, description, JSON schema and risk.
3. Add unit tests mirroring `tests/tools/*.test.ts` (happy path, escape attempts, truncation/blocked cases).
4. Keep coverage at the thresholds in `vitest.config.mts`; `bun run verify` enforces them (see [development](./development.md)).
