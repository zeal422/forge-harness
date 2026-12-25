# Tools

The registry in `lib/tools/registry.ts` exposes the 12 built-in tools plus any MCP tools registered from `forge.json` for the run. Every tool declares a JSON schema, a risk class (`read`, `write`, `execute`, `network`, `interactive`) and an implementation that receives a `ToolContext` with the session workspace, abort signal, todo and ask-user callbacks, redaction secrets, an optional store, and an emit function for progress events.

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
