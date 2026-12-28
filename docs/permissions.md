# Permissions & security

Forge lets an agent do real work on real files, so the permission layer matters most. This document describes the decision model, the rule system (forge.json and remembered approvals), the approval UX and the sandboxing guarantees.

## Permission modes

The mode is selected per session in the composer and sent with every run. Changing it on an existing idle session persists immediately through the session PATCH (optimistic UI, failure rollback to the confirmed mode, and `/mode` shows the server-effective mode). An explicit `permissionMode` PATCH during an active run returns 409 in the same process (title, model, provider, and prompt-only PATCHes are unaffected, including under Vercel auto coercion), and a run start waits for pending mode changes so its claim persists the effective mode. Session `updatedAt` values advance monotonically from each row's persisted timestamp on every write, and the client keeps the mode-ordering baseline separate from the displayed snapshot timestamp, so delayed PATCH, detail, or list responses cannot regress the displayed mode. TopBar and composer show the same allowed-mode-clamped value.

| Mode      | Reads | Writes / shell    | Network | Ask user |
| --------- | ----- | ----------------- | ------- | -------- |
| `auto`    | allow | allow             | allow   | allow    |
| `default` | allow | approval required | allow   | allow    |
| `plan`    | allow | denied            | allow   | allow    |

- `default` is the recommended mode for interactive work: the agent can read, search and browse, but every write or command shows an approval card first.
- `auto` is for trusted, repetitive tasks where you want zero interruptions.
- `plan` makes the session read-only, which suits code review, architecture questions and dry-run planning. It also skips `forge.json` setup commands, MCP server startup, and HTTP hooks, because project config is itself code execution; a warning is shown when any of them are skipped. In `default` and `auto` modes those commands and hooks do run from the workspace config in a trusted workspace (see [Workspace trust](#workspace-trust): an untrusted workspace skips them in every mode). Changing permission mode never edits saved rules; which saved rules apply depends on trust and scope (see Workspace trust below). Hooks in trusted modes are trusted config: payloads carry redacted arguments and output plus non-secret metadata. Destinations are public-only by default: loopback, private, link-local, and cloud-metadata addresses are refused, every redirect hop is revalidated, each connection is pinned to its validated DNS answers on a fresh unpooled connection, redirects follow at most 5 times (6 requests) with body headers dropped on the GET switch, and response bodies stream under a 100,000 character cap inside the 5 second deadline. If a response body stalls, errors, or fails to decode, the received HTTP status still decides the verdict. A local hook receiver needs the operator opt-in `FORGE_HOOK_ALLOW_PRIVATE=1` in the server environment. Workspace config can never enable private destinations.

## Decision order

`evaluatePermission` in `lib/agent/permissions.ts` applies, in order:

1. Any matching **deny rule** (from `forge.json`, saved rules, or a custom agent) denies, regardless of mode or risk. Deny always wins.
2. In `plan` mode, `write` and `execute` are denied outright; ask and allow rules cannot override the plan gate.
3. Any matching **ask rule** requires approval, ahead of the risk defaults and mode defaults below. The approval reason names the matching rule. Ask rules therefore re-gate normally auto-allowed read, network, and interactive tools (including read-only bash classifications and the read/network/interactive tools still available in plan mode), and they always beat allow rules, so "always allow and remember" cannot override an ask rule.
4. `read`, `interactive` and `network` tools are allowed.
5. Any matching **allow rule** allows without prompting.
6. If the tool is on the run's allowlist (created by "allow once" answers within the same run), allow.
7. In `auto` mode, allow everything.
8. Otherwise (`default`), `write` and `execute` require approval.

Approvals support three answers: **allow once**, **allow and remember (save a rule)** and **deny**. Resolution POSTs require `sessionId`, the provider `callId`, and the server-minted `interactionId` from the pending card. The server registry keys pending entries by `interactionId`, so concurrent interactions in one session (including a main-loop question beside a background-subagent approval) stay independent even when provider call ids repeat, and cleanup only ever removes its own entry. The approvals response reports `ruleSaved` separately from the redacted display `savedRule`, plus `ruleActive` for whether the saved rule applies right now: on an untrusted workspace the rule persists but stays inert, and the card says it takes effect once the workspace is trusted instead of plainly confirming. The card confirms a saved rule, confirms generically when no safe display exists, or warns that the approval was allowed but the rule could not be saved. A definitive local 404 (`interaction-not-found`) clears the stale card; a Vercel instance-ambiguous 404 keeps it with a warning, because the interaction may live on another instance. Denials are fed back to the model as a `denied` tool result so it can adapt instead of crashing. The run allowlist covers the rest of the current run; the remembered rule persists across runs in the same workspace.

## Rules: forge.json and remembered approvals

Rules are strings of the form `tool` (matches every use) or `tool(specifier)` (glob over the tool's specifier). They come from two places:

- `forge.json` in the workspace root:

  ```json
  {
    "permissions": {
      "allow": ["bash(git status*)", "bash(bun run build*)", "write_file(docs/**)"],
      "ask": ["bash(deploy *)"],
      "deny": ["fetch_url(domain:internal.example.com)", "bash(rm *)"]
    }
  }
  ```

- The `permission_rules` table in SQLite, written when you click **Always allow and remember**. The proposed pattern is the command prefix for bash (first three words plus `*`), the parent directory for `write_file` / `edit_file` (`dir/**`, `*` for root files), the host for `fetch_url` (`domain:host`), and the bare tool name for everything else. Remembered approvals save as **workspace-scoped** rules (the pending run's canonical workspace path, resolved server-side; if that resolution fails, or the captured folder's current identity no longer matches the identity captured at run start (same-path replacement), the save is skipped and the card reports `ruleSaved: false`). Saved rules carry one of three scopes: `global` applies in every workspace and session, `workspace` applies only when the run's canonical workspace path matches, and `session` applies only to its session. The permissions API accepts `effect: allow | ask | deny` and `scope: global | workspace | session` (default `global`); workspace and session scopes require a `sessionId` naming an existing session, and the workspace path is always resolved from that session server-side, never accepted from the client. Legacy `project` rows migrated to `global` at schema v5 with identical behavior. One tradeoff to know: a saved pattern keeps its original specifier text in the local database so it can still match, even when the command prefix contained a secret-shaped value. Client-facing displays (approval responses and `GET`/`POST /api/permissions`) redact credential-bearing patterns, including credentials observed earlier in this process, so rotating a credential out of configuration does not unmask a stored pattern; the stored rule itself is not rewritten.

Specifier semantics per tool:

| Tool                                            | Specifier                                      |
| ----------------------------------------------- | ---------------------------------------------- |
| `bash`                                          | the command line, glob-matched                 |
| `read_file`/`write_file`/`edit_file`/`list_dir` | workspace-relative path glob                   |
| `glob`/`grep`                                   | the pattern string, glob-matched               |
| `fetch_url`                                     | `domain:host` matches that host and subdomains |
| everything else                                 | bare tool name only                            |

Globs follow `*` (one path segment), `**` (any depth) and `?` (one character); everything else is literal. For bash, deny and ask rules hit when **any** subcommand matches and allow rules require **every** subcommand to match, so a remembered `git status*` never auto-approves `git status && rm -rf build`.

Custom agents can declare narrower policy in their `.forge/agents/<name>.md` frontmatter: `permissionMode` (also `permission-mode`) of `auto`, `default`, or `plan`, and `allow`/`ask`/`deny` rule lists (dash lists, inline lists, or a scalar single rule). The effective subagent mode is the stricter of the parent run mode and the agent mode, so an agent can narrow but never widen. Agent rules combine under the parent run rules, so an agent allow cannot override a parent deny or ask. Invalid agent permission fields skip the agent file with a config error like other invalid agent fields.

Manage saved rules through `GET` / `POST` / `DELETE /api/permissions`. `GET` with a `sessionId` returns global rules plus that session's workspace and session rules; without one it returns global rules only. A malformed or unreadable `forge.json` never breaks a run: the loader reports the problem in its `errors` list and falls back to defaults. A missing `forge.json` is the ordinary no-config case and reports nothing; any other read error is surfaced as a config warning.

## Approval UX

- While a tool waits for a decision, the run is parked (the model gets nothing until you answer).
- Approval cards appear inline in the chat timeline and show tool name, arguments and the reason the gate triggered.
- "Always allow and remember" saves the proposed rule to the database as a workspace-scoped rule and reports the saved pattern in the response (`savedRule`). An ask or deny rule still wins over the remembered allow on later runs.
- Subagent approval requests bubble up to the parent run so they are visible even while the child is streaming.

## Workspace trust

Each workspace folder has a trust decision stored by canonical path (`workspace_trust` table), toggled from the workspace panel or through `GET`/`POST /api/workspace/trust`. The POST is bound to the displayed workspace: it carries the workspace path the client loaded (lexically compared server-side, never realpath-resolved from the client string) and answers 409 `workspace-changed` without writing when the session's folder has moved since load. An aborted POST writes nothing (499), even when the abort lands while the body is being read. `GET` returns `{ trusted, workspace }` with the current workspace. Sessions sharing one workspace reconcile live: a commit published from one session's toggle updates the others without a manual refresh, and concurrent toggles on one workspace are serialized client-side so publication order matches commit order. The default is untrusted when no row exists, so a newly seen, moved, or copied folder runs no project config until the user trusts it. Schema v7 seeded trusted rows for folders already known at upgrade time (registered projects, session folder snapshots, and existing scratch session folders), so existing workspaces keep working; folders first seen after the upgrade require an explicit trust toggle. That seeding is alias-safe: stored paths seed only when already canonical (missing legacy paths keep their lexical key), and unrecorded scratch folders derive only through a real non-symlink workspaces root, so a symlinked alias or retargeted root seeds neither itself nor its target. Schema v8 repairs databases the shipped v7 derivation already ran on: under a still-symlinked root it deletes the derived trusted rows, and under a since-fixed real root it keeps the legitimate canonical-root row while deleting stale replacement rows for scratch sessions unless backed by a project folder or a session folder snapshot. Recorded scratch paths do not back a row, so a path backfilled under a retargeted root fails closed too. Unrelated explicit decisions are preserved; under a still-symlinked root an explicit trusted row on the replacement target itself cannot be distinguished from the auto-seeded row and is removed (fail-closed). The runner captures trust once at run start, and the capture governs the whole run including subagents; flipping the toggle mid-run only affects later runs. In an untrusted workspace, in every mode:

- `forge.json` setup commands, MCP server startup, and HTTP hooks do not run (a config warning says so, taking precedence over the plan-mode skip warning when both apply).
- Policy is restriction-only for workspace-controlled config: `forge.json` allow rules are ignored while its deny and ask rules still apply, and custom agent allow grants are ignored while their ask/deny rules and mode narrowing still apply.
- Saved database deny and ask rules from every scope stay fully effective, and saved global allow rules stay as cross-workspace user policy. Saved workspace-scope and session-scope allow rules are dropped until the workspace is trusted again. User approvals and the run allowlist stay effective, and instructions, skills, commands, and custom agent definitions still load as prompt and tool metadata.

Trust is keyed to the canonical workspace path: symlinked aliases of one folder share a decision. `GET /api/workspace?sessionId=` also reports the current `trusted` value. A managed scratch folder's trust row is cleared only after its deletion is confirmed (or the folder is already gone), atomically with the session row and its session-scoped rules in one transaction; a failed removal or row delete keeps all three, so an untrusted workspace is never silently re-trusted by a failed delete and no orphan trust row survives a deleted session.

## Workspace sandboxing

Every session has its own workspace directory under `HARNESS_WORKSPACES/<sessionId>/`.

- All file tool paths are resolved against the workspace root; `..` segments that resolve outside are rejected.
- Symlinks that point outside the workspace are rejected (the check follows the resolved real path).
- `list_dir`, `glob` and `grep` operate only inside the workspace.
- Deleting a scratch session deletes its workspace (see Session delete in [Projects](./projects.md) for the recorded-identity and retry rules).

## Bash hardening

- Runs in its own process group; timeouts and aborts send `SIGTERM` first, then `SIGKILL` to the whole group after a 500 ms grace period so a child can flush pending writes.
- Minimal environment: harness credentials and inherited API keys are not passed to the command. Bash, setup commands, MCP servers, and git metadata reads all use the same fixed allowlist from `lib/child-environment.ts` (only `PATH`, `HOME`, and `TMPDIR` come from the host environment, with safe fallbacks when missing or empty; the `PATH` fallback assumes POSIX). Forge does not inject `NODE_ENV` into these children, though a command's own inline assignment or explicit MCP server env config still applies. The bubblewrap availability probe runs `/bin/true` internally with its own probe environment and is not a user command environment.
- Output is capped; bash keeps a capped log on disk (newest 200 files, 50 MB total) viewable per tool call.
- A blocklist refuses commands matching dangerous patterns, including reads of common credential files such as `.env`, private keys, and the generated `.secret` key file, plus filesystem formatting, block-device writes, and fork bombs. The blocklist runs inside `runBash` and is the final deny, independent of permissions.

### Read-only classification

Before the permission gate, bash classifies the command line (`classifyBashCommand` in `lib/tools/bash-classify.ts`):

- Compound commands are split on `&&`, `||`, `;`, `|`, `&` and newlines, respecting quotes; wrappers (`timeout`, `nice`, `nohup`, `command`, `exec`, `stdbuf`, `env`, `VAR=value` prefixes) are stripped per subcommand.
- Every subcommand must be in the read-only allowlist (file inspection commands, guarded `git` subcommands such as `status`, `log`, `diff`, `branch` without `-D`, version-only invocations, `find` without `-delete`/`-exec`) for the call to be treated as `read` risk, which runs without approval in default mode.
- Output redirects (`>`), process substitution (`<(`), and command substitutions (`$(...)`, backticks) force `execute`, so `echo $(cat secret)` never auto-runs.
- Anything ambiguous classifies as `execute`; the worst case is one approval prompt, never silent execution.

## Web tooling

`fetch_url` validates the URL, resolves the host, refuses localhost, private ranges (RFC 1918), link-local and cloud-metadata addresses, and hostnames that resolve to private addresses. It re-checks every redirect hop, pins each connection to the validated addresses so a re-lookup at connect time cannot rebind the request, and caps response size and time. `web_search` calls the Z.AI search API with the configured provider key.

## Credentials

- Provider API keys and OAuth tokens are encrypted with AES-256-GCM before they are stored. Env-derived master keys are stretched with scrypt and a random per-credential salt (see [providers](./providers.md) for the key setup).
- Secrets never reach the browser: the providers modal works with masked previews (`gsk_…cdef`) only.
- Environment variables are read at run time but never persisted.

## Network exposure

By default the dev and start scripts bind `127.0.0.1:3000`. With no token configured, Forge runs ungated for loopback hosts only: the proxy warns once at startup path, accepts loopback Host values, and refuses non-loopback hosts with 403. Malformed, empty, or path/query/fragment-bearing Host headers (including trailing delimiters and raw `@` or backslash characters) are refused with 403 as well. That protects the local instance from DNS-rebinding pages, but it is not authentication for a local user.

For network-reachable serving, use `dev:network` or `start:network` with `FORGE_ACCESS_TOKEN` set. Those commands bind all interfaces through `scripts/serve-network.mjs` and refuse to start without a token. With a token set, the proxy gate in `proxy.ts` requires a session cookie (issued by `/api/auth` after the `/login` page) or `Authorization: Bearer <token>` for every page and API request. Keep the token long and random, and put the app behind TLS; the cookie is `HttpOnly` and `SameSite=Lax`, and gets the `Secure` flag automatically when the request arrived over HTTPS.

Failed sign-ins are rate limited in memory. Ten failures from one client trip a 60-second lockout measured from the most recent recorded failure, and a global 30-failure budget backs the per-client one up. When a lockout is served, its bucket resets, so one stray failure after release does not immediately re-lock everyone. On a direct bind the `X-Forwarded-For` header is client-controlled, so rotating it cannot create fresh per-client budgets; with `FORGE_TRUST_PROXY` set, forwarded addresses segment the per-client budget behind a proxy that overwrites the header. The 429 answers before the token is validated, so a tripped lockout stops candidates from being tested rather than only slowing responses. A correct sign-in clears that client's failure history, and `Authorization: Bearer` bypasses `/api/auth` entirely if a lockout ever gets in the way.

This is a deliberate availability trade-off: while a lockout is armed, browser sign-ins are unavailable, and an attacker can repeatedly trip new lockouts by spending fresh failure budgets. That still loses to rate limiting, because guessing stays slow, while Bearer scripts and operators keep working and restarting the server clears the in-memory limiter.

Keep the plain `dev` and `start` commands on loopback when no remote access is needed. Use the network commands only when remote access is required, with a token set and TLS in front.

## Honest limits

Forge is a local development tool. On loopback with no token set it does not authenticate its own UI, and the bash sandbox is a blocklist, not a jail. Do not expose it to untrusted users. For multi-tenant isolation, put sessions in containers; session file tools funnel through `lib/workspace.ts`, so the swap is smaller than the full filesystem surface.
