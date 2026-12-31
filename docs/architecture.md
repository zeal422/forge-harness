# Architecture

## System overview

```
Browser (Next.js App Router, React 19)
  ├── chat timeline + composer + tool cards + approvals + questions
  ├── workspace file tree / code preview / todo tracker / run stats
  ├── settings window (providers, model and mode defaults, projects, runtime)
  └── fetch SSE ───────────────┐
                               ▼
Next.js proxy (FORGE_ACCESS_TOKEN gate when configured; loopback-only when unset)
                               │
                               ▼
Next.js API routes (port 3000)
  ├── /api/sessions                  CRUD + export/import + rewind
  ├── /api/sessions/:id/messages     POST → SSE stream (one run)
  ├── /api/sessions/:id/abort        abort the active run
  ├── /api/sessions/:id/compact      summarize and drop older messages now
  ├── /api/approvals                 allow / deny / always allow (saves a rule)
  ├── /api/questions                 answer an ask_user prompt
  ├── /api/permissions               saved permission rules (GET/POST/DELETE)
  ├── /api/workspace                 file tree + content + trust (GET/POST .../trust)
  ├── /api/providers                 provider catalog + credential summaries
  ├── /api/providers/:id/credentials store / delete a BYOK key
  ├── /api/providers/:id/test        live connection test
  ├── /api/providers/:id/oauth/*     OAuth start + callback (PKCE)
  ├── /api/settings                  persisted defaults (GET/PATCH, strict validation)
  ├── /api/projects                  project folders: list, add, rename, pin, archive,
  │                                  change folder, unregister (metadata only), purge (picker, sessions too)
  ├── /api/projects/browse           server-side subdirectory listing for the picker
  └── /api/config, /api/health
                               │
                               ▼
lib/agent
  ├── loop.ts           turn loop, persistence, abort, steering drains,
  │                     snapshot capture, hooks, cost
  ├── tool-execution.ts one tool call: lookup, permission gate, approval,
  │                     hooks, timeout, persistence and result emission
  ├── history.ts        stored messages → provider history, safe event emit
  ├── run-types.ts      RunDeps / RunResult shared by loop and tool execution
  ├── subagent.ts       runSubagent factory (isolated, non-persisted loop)
  ├── permissions.ts    deny/ask/allow rules + risk-based decisions per mode
  ├── compaction.ts     character-history budget (160,000 chars): summarize, trim, reject
  ├── prompts.ts        system prompt with workspace, git status when available, todos and project
  │                     instruction context (AGENTS.md/CLAUDE.md/GEMINI.md)
  ├── run-registry.ts   active runs, pending approvals/questions, message queue
  ├── session-runner.ts wires a session id to a provider LLM client, loads
  │                     forge.json (MCP, hooks, sandbox, smallModel), runs the
  │                     setup phase, flushes late background results
  ├── run-secrets.ts    guarded secret resolution, credential-aware argument
  │                     copies, and the shared stored tool-call redaction
  ├── setup-phase.ts    forge.json sandbox setup commands before the loop
  ├── hooks.ts          HTTP hooks (preToolUse / postToolUse / runEnd)
  ├── snapshots.ts      workspace capture/diff/restore for rewind
  ├── background.ts     background subagent queue (max 3)
  └── llm/              protocol adapters: shared SSE/tool-call plumbing,
                        openai-compatible.ts, anthropic.ts, zai.ts
                               │
                               ▼
lib/providers
  ├── presets.ts        provider catalog (Z.AI, first-party clouds,
  │                     regional providers, aggregators, local/custom endpoints)
  ├── registry.ts       preset lookup and environment base URL overrides
  ├── credentials.ts    credential resolution: stored → environment → none
  ├── oauth.ts          PKCE authorization-code flow + token refresh
  ├── crypto.ts         AES-256-GCM encryption for stored secrets
  ├── rotation.ts       credential payload rotation between secrets
  └── llm-factory.ts    resolves credentials, picks the adapter
                               │
                               ▼
lib/config             forge.json loader (strict zod schema: permissions,
                       smallModel, hooks, mcpServers, sandbox)
lib/child-environment  minimal child-process environment shared by bash,
                       setup commands, MCP servers, and git metadata reads
lib/tools              13 built-in tools + mcp.ts (stdio MCP client) +
                       sandbox.ts (bubblewrap wrapper) ──▶
lib/workspace (path safety) ──▶ lib/db (node:sqlite, incl. the
                       permission_rules, workspace_trust, snapshots and oauth_pending tables)
```

## The agent loop

`runAgentLoop` in `lib/agent/loop.ts` drives one run:

1. Persist the user message and add it to the in-memory history.
2. Rebuild the system prompt (`lib/agent/prompts.ts`) with the workspace path, git status, current todos, permission mode, the tool index, the project instruction file (AGENTS.md, CLAUDE.md or GEMINI.md, first match, 16KB cap) and `LESSONS.md` under its own 8KB cap keeping the newest entries when truncated, loaded even when no instruction file exists, plus runtime skills from `.forge/skills/` listed by id, label, and description only (bodies load on demand through the `skill` tool). Session setup (`lib/agent/session-runner.ts`) collects the full instruction snapshot once per run through `collectProjectInstructions` after the sandbox setup phase runs (so setup-generated instruction files are included; plan mode skips setup and still collects): the user-level global file (`lib/agent/instructions.ts`, resolved from `FORGE_GLOBAL_INSTRUCTIONS`, then XDG, then the home fallback, capped at 8 KiB), the root file, nested subdirectory instructions (bounded sorted walk that never follows directory symlinks, with per-file and total caps), and path-scoped rules from `.forge/rules/` (`lib/agent/rules.ts`), with the snapshot's loader diagnostics emitted as `config_warning` diagnostics in every mode. The snapshot travels through `RunDeps.instructions` so the loop does not re-read when one is provided (direct loop callers keep the collect-there fallback) and subagents inherit the same snapshot. Rendering orders global, root, nested, matching rules, then lessons, with explicit precedence wording. Session setup also loads custom slash commands from `.forge/commands/` (`lib/agent/custom-commands.ts`) so invalid files and built-in collisions surface as `config_warning` diagnostics in every mode; templates are not held per run, because invoking one re-reads and re-validates the file through `/api/workspace/slash-commands/expand` and sends the expanded prompt through the normal message path.
3. Compact if needed (`lib/agent/compaction.ts`): history is measured in characters (`historyChars`: message content plus tool-call names and arguments) against a 160,000-character budget. A preflight check rejects histories whose unavoidable kept tail already exceeds the budget before any summarizer call; otherwise older messages are summarized, oversized tool results and assistant texts are trimmed with markers (never user messages, tool-call arguments, or the newest two messages), and the final candidate is rechecked after summary insertion. If it still exceeds the budget, the run fails with a content-free error before the main model call and no compaction event is emitted. Recent tool call/result pairs are kept paired. Manual `/compact` is a separate path: it measures persisted rows only (no live system prompt), persists the reduction, and warns when the result remains over budget, so a manual under-budget result does not guarantee the next automatic run fits once the system prompt is prepended. Token-level and full serialized-request budgeting remain future work.
4. Stream the model response through the provider adapter (`LLMClient.stream`). Text deltas are buffered to turn end, redacted, and then emitted as SSE events.
5. Execute tool calls one at a time. Each call is evaluated against the permission policy (`lib/agent/permissions.ts`): deny rules from `forge.json`, the `permission_rules` table, and any selected custom agent first, then the plan gate for write/execute risks, then ask rules, then risk defaults and allow rules, the run allowlist, and mode defaults. Workspace trust (`lib/workspace-trust.ts`, keyed by canonical path in the `workspace_trust` table) is captured once at run start: untrusted runs skip `forge.json` setup, MCP startup, and hooks, and project-controlled allow grants stop applying while deny/ask and saved user rules persist. An `ask` decision parks the run in the run registry until the user posts an approval decision; "always allow" persists the proposed rule scoped to the run workspace for future runs. Custom agents narrow via the stricter of parent and agent mode plus their own rules, applied in foreground and background subagent runs alike. Every subagent entry point treats an omitted workspace-trust value as untrusted, so direct callers get no project hooks and no agent allow grants unless they pass trust explicitly.
6. Feed results back as tool messages, truncated for the model, stored in SQLite (bash also keeps a capped log file on disk). Before any of that happens, every tool result passes the secret redactor (`lib/security/redact.ts`): credential-shaped values (provider key prefixes, bearer/basic credentials, `key=value` assignments to secret-named keys) and the operator's configured secret values are replaced with `[redacted]` in the output text, the structured data blob and the bash log file. `read_file` results are exempt for ordinary files; credential-shaped files lose the exemption and are redacted. Paths that bypass this choke point redact with the same helper instead: bash capture and its log file inside `runBash` (unconditionally, even with no configured secrets), the forge.json setup phase echoes, subagent loops (the same refreshed secret getter is forwarded through the subagent runner) and late background subagent results before they are persisted as transcript messages. Tool arguments are redacted with the same helper before they are persisted, emitted as events (including `assistant_end`, where valid JSON arguments are parsed and redacted field by field and malformed argument strings are omitted rather than forwarded; streamed text is buffered to turn end and text-redacted for the delta, persisted content, `assistant_end`, and returned final text, while in-run history keeps the original), sent to approval prompts or handed to HTTP hooks, so stored args resent from history and exported sessions carry no secrets either (the executing tool and permission evaluation still see the originals). Structured redaction masks values under credential-named fields whole, and the secret set is refreshed with a forced cache bypass at outward boundaries (`assistant_end`, initial tool-call surfaces, and after approval and hook waits) so later surfaces use credentials added while waiting, while values observed earlier in the run stay in the set so a rotated-out credential still masks. Private-key blocks (PEM, OpenSSH and PGP armor) mask as whole blocks, and credential-file reads also mask bare long hex values. Digit-only values under known token counter/expiry keys (`access_token_expires_at`, `max_tokens`, `prompt_tokens`) pass through unmasked because they are timestamps and counters, while digit values under other token-named or secret-named keys mask like any credential. Credential-path argument copies additionally mask every assignment value (including in diffs and commented lines), matching credential-file results. The `postToolUse` hook payload redacts the full tool output before the 60k truncation, so no secret fragment survives at a cap boundary, while transcripts and history keep the ordinary `read_file` exemption. Credential context for that masking comes from argument or result paths, so raw content returned without `data.path` still masks every assignment in history, stored results, and hook payloads. Interactive surfaces redact at emission: `question` and `question_answered` events, pending-question listings, `subagent_log` messages (background starts carry the real tool call id), `todo_update` events and persisted todos (in-run prompt todos stay raw), and compaction summaries (the automatic emit copy redacts the full pre-8000 summary before slicing while the history candidate keeps its raw 8,000 slice; manual summaries redact before the 8,000 cap and persist). Stored title, system prompt, todos, context-summary contents, `meta.error` strings, and legacy stored tool-call arguments and applicable results (including v0.2.0 rows whose arguments were persisted raw) are redacted on copies at session creation, detail, list, and export serialization and in provider-facing history rebuilds, with stored rows unchanged and the ordinary `read_file` exemption mirrored through the shared stored-call helper. Fatal error text is redacted once at construction in the loop catch, both runner catches, and the messages-route catch, so error events, `run_completed.error`, returned run errors, and persisted or served `meta.error` carry redacted text while benign errors stay byte-identical. Every stored message body (user, assistant, and system) redacts on read copies and provider history rebuilds while stored rows stay raw. The pure shape redactor lives in `lib/security/redact-shapes.ts` (re-exported by `lib/security/redact.ts`) and masks complete URL userinfo passwords on every string; exempt ordinary `read_file` copies get only that narrow mask. The opt-in `redactIncompleteCredentialTail` helper (in `lib/security/redact-incomplete-tail.ts`) runs only at assistant boundaries: normal and aborted assistant output before persistence and emission, assistant and context-summary read copies and history (server calls also mask truncated configured-secret prefixes of at least 6 characters; shorter prefixes stay visible by design), the displayed 4,000-character automatic compaction event and the persisted manual 8,000-character summary after slicing (the automatic in-memory provider candidate stays unchanged), and the client `assistant_end` and terminal flush. It never runs inside public `redactText` or on tool output, titles, todos, system prompts, ordinary user bodies, or exempt `read_file` content, so `http://redis:6379` and `sk-test` prose survive there. Provider-facing history maps persisted row ids to unique provider-safe tool ids (`[A-Za-z0-9_-]+`, collision-resolved, paired across call and result); client and UI ids stay exact row ids. Plan mode runs no project hooks; in trusted modes hooks remain supported with redacted payloads.
7. Repeat until the model stops calling tools (`completed`), the turn limit is hit (`max_turns`), the run is aborted (`aborted`), or an error bubbles (`error`).

Subagents reuse the same loop with an isolated context and a restricted tool set (no nested `subagent`, no `ask_user`); they receive the same refreshed secret getter so their tool output redacts identically. A subagent that ends in any non-completed status, or whose loop rejects before returning a status, fails with a generic status-specific message in both foreground tool results and background delivery; raw loop error text is never forwarded. Only a completed subagent with empty text reports the benign finished-without-summary result. With `background: true` they run detached and their results are redacted and injected at the next turn boundary as transcript messages. Messages posted while a run is active are queued in the run registry and flushed the same way (mid-run steering).

## SSE event protocol

`POST /api/sessions/:id/messages` returns `text/event-stream`. Every line is `data: <json>` and the payload is one of the `AgentEvent` variants defined in `lib/agent/types.ts`:

| Event               | Payload                                                                     | Meaning                                   |
| ------------------- | --------------------------------------------------------------------------- | ----------------------------------------- |
| `run_started`       | `runId, sessionId, model, permissionMode`                                   | The run is live                           |
| `turn_started`      | `turn, maxTurns`                                                            | A new turn began                          |
| `assistant_start`   | `messageId, turn`                                                           | A new assistant message begins            |
| `text_delta`        | `messageId, delta`                                                          | Incremental assistant text                |
| `assistant_end`     | `messageId, content, toolCalls, usage?`                                     | Assistant message finalized               |
| `tool_call`         | `callId, toolCallInstanceId, messageId, tool, args, risk`                   | The agent invoked a tool                  |
| `tool_result`       | `callId, toolCallInstanceId, tool, status, output, data?, durationMs`       | Tool finished (success / error / denied)  |
| `approval_required` | `callId, interactionId, toolCallInstanceId, tool, args, reason`             | User decision needed before the tool runs |
| `approval_resolved` | `callId, interactionId, toolCallInstanceId, decision`                       | The user allowed or denied                |
| `user_message`      | `messageId?, content, synthetic?`                                           | Steering or background-subagent message   |
| `config_warning`    | `messages[]`                                                                | forge.json problems (run continues)       |
| `question`          | `callId, interactionId, toolCallInstanceId, question, options?, optionIds?` | `ask_user` is waiting for an answer       |
| `question_answered` | `callId, interactionId, toolCallInstanceId, answer`                         | The user answered                         |
| `todo_update`       | `todos`                                                                     | The todo list was replaced                |
| `compaction`        | `droppedMessages, summary`                                                  | History was compacted or trimmed          |
| `usage`             | `usage, cumulative`                                                         | Token usage update                        |
| `run_completed`     | `status, error?, stats`                                                     | Terminal state + totals                   |
| `error`             | `message, fatal?`                                                           | Non-fatal or fatal error                  |
| `subagent_log`      | `callId, toolCallInstanceId?, message`                                      | Progress line from a subagent             |

Question labels are redacted in events and pending listings, while `optionIds` travel parallel to the redacted options. Every approval and question carries a server-minted `interactionId` and the durable `toolCallInstanceId` (the persisted tool row id) from registration through events, pending listings, hydration, callbacks, and resolution POSTs; the server registry keys pending entries by `interactionId` and the client keys its pending maps by `toolCallInstanceId`, so duplicate provider call ids keep distinct cards and resolve independently. Terminal `approval_resolved` and `question_answered` events carry the originating `interactionId` and clear only their own card. Button clicks post the stable `optionId` (plus the session id and interaction id) and the server resolves the exact raw pending option, so colliding redacted labels still round-trip distinctly and outward results stay redacted. With a valid identity triple, missing, unknown, or malformed `optionId` values resolve only the literal submitted answer and never map a redacted label to a raw option. Pre-update tabs that omit required identity fields instead get a 400, the question stays pending, and a reload is required before answering. Options are capped at 8,000 chars at creation, and the registry enforces the 8,000-char limit contextually after ID lookup: matching IDs and exact expanded display labels (captured at emission, issued by a listing, or under current secrets) may resolve up to the 100,000-char transport max, while other over-long literals are rejected without consuming the pending question.

The shell re-syncs from `GET /api/sessions/:id` after the stream ends (normal completion, abort or disconnect), so a dropped connection can never leave the UI in a stale running state. Stream consumer cancellation and request abort only stop transport writes (separate stream-cancel, request-abort, and controller-closed states); a claimed local run keeps going after reload, tab close, or session switch, and pending approvals and questions rehydrate through detail plus polling on return. Stale poll snapshots (fetched before the latest pending or run mutation) are rejected wholesale and keep polling until a current snapshot arrives; only accepted terminal snapshots settle and stop polling. Explicit Stop and guarded DELETE (409 while the run has not terminated on the handling instance) remain the abort paths. The client sanitizes every event once at intake before proof, toasts, or state, withholding `text_delta` frames in a `StreamIntakeState` buffer owned by the stream hook (cleared on send, fresh steer, stop, switch, load, rewind, and resync) and materializing only sanitized whole content at `assistant_end` or the terminal flush. Structural ids (`runId`, `sessionId`, `messageId`, `callId`, `toolCallInstanceId`, `interactionId`, `optionIds`, todo ids) copy byte-for-byte, including provider-originated ids, which are trusted protocol identifiers; content fields sanitize with shape redaction only, because the browser has no configured secret list. The client `tool_result` pass sees `output` and `data` but never the original tool arguments, so it derives credential-path context from `data` path fields only and the server stays authoritative there. Setup-phase logs carry no `toolCallInstanceId` and are stored separately from tool instance logs, so they can never alias a tool card (including one whose row id is literally `setup`).

## Persistence

`lib/db/` (SQLite via `node:sqlite`, one file at `HARNESS_DB`). `store.ts` is a thin facade; domain SQL lives in `repositories/`, schema and migrations in `schema.ts`, and credential payload rotation SQL in `lib/providers/rotation.ts`:

| Table                  | Contents                                                                                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions`             | title, status, model, provider id, permission mode, project id and workspace folder snapshot, recorded scratch workspace identity (canonical path plus device/inode, schema v6, plus birth time where reported, schema v7), system prompt, todos, stats |
| `projects`             | registered project folders (canonical path unique, pinned/archived flags)                                                                                                                                                                               |
| `app_settings`         | single-row persisted defaults: provider, model, permission mode, last project                                                                                                                                                                           |
| `messages`             | role, content, meta (usage, model), linked tool calls                                                                                                                                                                                                   |
| `tool_calls`           | tool name, args, status, result, diff data, duration, message linkage                                                                                                                                                                                   |
| `provider_credentials` | provider credentials, encrypted (AES-256-GCM), one row per provider                                                                                                                                                                                     |
| `permission_rules`     | allow/ask/deny rules with global, workspace, or session scope                                                                                                                                                                                           |
| `workspace_trust`      | per-workspace trust decision keyed by canonical path (missing row means untrusted; schema v7 seeded rows grandfather folders known at upgrade, and schema v8 repairs replacement-root seeds the shipped v7 derivation created)                          |
| `snapshots`            | before-state of files changed while producing a message                                                                                                                                                                                                 |
| `oauth_pending`        | in-flight OAuth flows (redirect PKCE, ChatGPT loopback, GitHub device; schema v9). App-callback and device logins survive restarts; the ChatGPT loopback listener is process-local and is not restored. Rows expire absolutely and are swept at lookup. |

Sessions get an `updated_at` bump on every write; the sidebar sorts on it. On boot, `cleanupStale()` marks runs and tool calls that were left `running` by a previous process as `interrupted`, so a crash never leaves phantom active runs. A fresh owned running claim is preserved entirely, including its active tool calls and `updated_at`.

The schema lives in `schema.ts`, row mapping in `mappers.ts`, and cross-table transactions in `repositories/compaction.ts` and `repositories/rewind.ts`.

Scratch sessions keep workspaces under `HARNESS_WORKSPACES/<sessionId>/`. Sessions attached to a project run directly in the project folder: `resolveWorkspaceForSession` (`lib/session-workspace.ts`) wraps `resolveSessionWorkspace` (`lib/workspace.ts`), the one resolution path for the runner, compaction, workspace routes, rewind, and approvals, and it prefers the project's current folder, then the session's detached folder snapshot (kept when a project is unregistered), then the managed scratch directory, returned in canonical realpath form for scratch sessions so snapshot binding compares real folders across symlinked ancestors. Every file tool resolves paths inside the resolved workspace and rejects `..` and symlink escapes (see [permissions](./permissions.md) and [projects](./projects.md)). Session delete removes only a managed scratch directory; project folders are never deleted by Forge.

## Run transparency

Run statistics live in `sessions.stats_json` (`RunStats`, `lib/types.ts`): token counters, tool-call count, turns, total runtime and accumulated cost accumulate across runs; `providerId` and `model` describe the most recent run and are replaced on each new run. The loop only merges usage the provider actually reported. A provider without usage reporting leaves the counters at zero, and the run panel shows "not reported" instead of inventing a number. Per-tool timing comes from the `tool_calls` rows (`duration_ms`, `status`); the run panel rolls them up per tool name and the transcript shows the same duration and status on each tool card. All of it is read from the store on render, so a page reload shows the same numbers.

The composer shows a context pill ("Context N% used", 11px with a status ring) that opens a popover with the estimate breakdown. The headline percent is against Forge's history budget before auto-compaction (`DEFAULT_MAX_HISTORY_CHARS` in `lib/utils.ts`, shared with `lib/agent/compaction.ts`), because that budget binds long before documented model windows (mostly 1M+ tokens) fill. The popover also shows the model window (`contextWindow` in the provider presets) as a secondary bar when documented, and says so honestly when it is not. The estimate (`lib/client/context-usage.ts`) mirrors the client-visible part of `historyChars(historyFromMessages(messages))`: user and assistant content, tool names plus stringified arguments, and tool result text with the same fallbacks history rebuild emits, at ~4 characters per token via `estimateCharsToTokens`, with per-category tokens summed exactly to the total. It excludes the assembled per-run system prompt and prompt context, images, and server-side replay state (reasoning and signed thinking blocks are stripped from client serializations), so actual usage can be higher and the popover discloses that. The stored `session.systemPrompt` field is not counted: the loop and history builder never read it. When compaction has run, its persisted summary message renders as an expandable "Compacted context" card in the transcript.

## Provider adapters

`LLMClient` is a single interface: `stream(request): AsyncGenerator<LLMChunk>` where a chunk is `text`, `tool_call`, `usage` or `finish`. Three adapters implement it:

- `ZaiLLMClient`: Z.AI on the OpenAI-compatible protocol with the user's own key (GLM models); remaps image attachments to a text note and sends the endpoint's `thinking` toggle over plain HTTP SSE.
- `OpenAICompatibleClient`: Chat Completions wire format; used for DeepSeek, OpenAI, OpenRouter, Groq and Ollama. Retries on 429/5xx, parses tool-call index deltas, tolerates missing fields.
- `AnthropicClient`: Anthropic Messages format with `x-api-key` / `anthropic-version` headers, `content_block_*` deltas and tool_use blocks.

`createLLMClientFor(store, providerId)` resolves the credential first (stored credential with OAuth refresh when configured, then environment variable, then credential-less local runtime) and then picks the adapter. See [providers](./providers.md) for the credential chain.
