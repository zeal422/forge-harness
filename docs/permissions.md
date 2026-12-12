# Permissions & security

Forge lets an agent do real work on real files, so the permission layer matters most. This document describes the decision model, the rule system (forge.json and remembered approvals), the approval UX and the sandboxing guarantees.

## Permission modes

The mode is selected per session in the composer and sent with every run.

| Mode      | Reads | Writes / shell    | Network | Ask user |
| --------- | ----- | ----------------- | ------- | -------- |
| `auto`    | allow | allow             | allow   | allow    |
| `default` | allow | approval required | allow   | allow    |
| `plan`    | allow | denied            | allow   | allow    |

- `default` is the recommended mode for interactive work: the agent can read, search and browse, but every write or command shows an approval card first.
- `auto` is for trusted, repetitive tasks where you want zero interruptions.
- `plan` makes the session read-only, which suits code review, architecture questions and dry-run planning.

## Decision order

`evaluatePermission` in `lib/agent/permissions.ts` applies, in order:

1. Any matching **deny rule** (from `forge.json` or saved rules) denies, regardless of mode or risk. Deny always wins.
2. `read`, `interactive` and `network` tools are allowed in every mode.
3. In `plan` mode, `write` and `execute` are denied outright; allow rules cannot override plan mode.
4. Any matching **allow rule** allows without prompting.
5. If the tool is on the run's allowlist (created by "allow once" answers within the same run), allow.
6. In `auto` mode, allow everything.
7. Otherwise (`default`), `write` and `execute` require approval.

Approvals support three answers: **allow once**, **allow and remember (save a rule)** and **deny**. Denials are fed back to the model as a `denied` tool result so it can adapt instead of crashing. The run allowlist covers the rest of the current run; the remembered rule persists across runs and sessions.

## Rules: forge.json and remembered approvals

Rules are strings of the form `tool` (matches every use) or `tool(specifier)` (glob over the tool's specifier). They come from two places:

- `forge.json` in the workspace root:

  ```json
  {
    "permissions": {
      "allow": ["bash(git status*)", "bash(bun run build*)", "write_file(docs/**)"],
      "deny": ["fetch_url(domain:internal.example.com)", "bash(rm *)"]
    }
  }
  ```

- The `permission_rules` table in SQLite, written when you click **Always allow and remember**. The proposed pattern is the command prefix for bash (first three words plus `*`), the parent directory for `write_file` / `edit_file` (`dir/**`, `*` for root files), the host for `fetch_url` (`domain:host`), and the bare tool name for everything else. Saved rules apply to all sessions (project scope).

Specifier semantics per tool:

| Tool                                            | Specifier                                      |
| ----------------------------------------------- | ---------------------------------------------- |
| `bash`                                          | the command line, glob-matched                 |
| `read_file`/`write_file`/`edit_file`/`list_dir` | workspace-relative path glob                   |
| `glob`/`grep`                                   | the pattern string, glob-matched               |
| `fetch_url`                                     | `domain:host` matches that host and subdomains |
| everything else                                 | bare tool name only                            |

Globs follow `*` (one path segment), `**` (any depth) and `?` (one character); everything else is literal. For bash, deny rules hit when **any** subcommand matches and allow rules require **every** subcommand to match, so a remembered `git status*` never auto-approves `git status && rm -rf build`.

Manage saved rules through `GET` / `POST` / `DELETE /api/permissions`. A malformed `forge.json` never breaks a run: the loader reports the problem in its `errors` list and falls back to defaults.

## Approval UX

- While a tool waits for a decision, the run is parked (the model gets nothing until you answer).
- Approval cards appear inline in the chat timeline and show tool name, arguments and the reason the gate triggered.
- "Always allow and remember" saves the proposed rule to the database and reports the saved pattern in the response (`savedRule`).
- Subagent approval requests bubble up to the parent run so they are visible even while the child is streaming.

## Workspace sandboxing

Every session has its own workspace directory under `HARNESS_WORKSPACES/<sessionId>/`.

- All file tool paths are resolved against the workspace root; `..` segments that resolve outside are rejected.
- Symlinks that point outside the workspace are rejected (the check follows the resolved real path).
- `list_dir`, `glob` and `grep` operate only inside the workspace.
- Deleting a session deletes its workspace.

## Bash hardening

- Runs in its own process group; timeouts and aborts send `SIGTERM` first, then `SIGKILL` to the whole group after a 500 ms grace period so a child can flush pending writes.
- Minimal environment: harness credentials and inherited API keys are not passed to the command.
- Output is capped; the full log is stored on disk and viewable per tool call.
- A blocklist refuses commands that read harness credential files, format filesystems, write to block devices, or attempt fork bombs. The blocklist runs inside `runBash` and is the final deny, independent of permissions.

### Read-only classification

Before the permission gate, bash classifies the command line (`classifyBashCommand` in `lib/tools/bash-classify.ts`):

- Compound commands are split on `&&`, `||`, `;`, `|`, `&` and newlines, respecting quotes; wrappers (`timeout`, `nice`, `nohup`, `command`, `exec`, `stdbuf`, `env`, `VAR=value` prefixes) are stripped per subcommand.
- Every subcommand must be in the read-only allowlist (file inspection commands, guarded `git` subcommands such as `status`, `log`, `diff`, `branch` without `-D`, version-only invocations, `find` without `-delete`/`-exec`) for the call to be treated as `read` risk, which runs without approval in default mode.
- Output redirects (`>`), process substitution (`<(`), and command substitutions (`$(...)`, backticks) force `execute`, so `echo $(cat secret)` never auto-runs.
- Anything ambiguous classifies as `execute`; the worst case is one approval prompt, never silent execution.

## Web tooling

`fetch_url` resolves the host and refuses localhost, private ranges (RFC 1918), link-local and cloud-metadata addresses before making the request, and re-checks every redirect hop. `web_search` calls the Z.AI search API with the configured provider key.

## Credentials

- Provider API keys and OAuth tokens are encrypted with AES-256-GCM before they are stored. Env-derived master keys are stretched with scrypt and a random per-credential salt (see [providers](./providers.md) for the key setup).
- Secrets never reach the browser: the providers modal works with masked previews (`gsk_…cdef`) only.
- Environment variables are read at run time but never persisted.

## Network exposure

By default Forge has no authentication: the dev and start scripts bind `0.0.0.0:3000` so the hosted preview works, and any process that can reach the port can use the API, including credential management and `auto` mode. Treat port 3000 like a shell account.

For any network-reachable deployment, set `FORGE_ACCESS_TOKEN`. The proxy gate (Next 16's middleware) then requires a session cookie (issued by `/api/auth` after the `/login` page) or `Authorization: Bearer <token>` for every page and API request. Keep the token long and random, and put the app behind TLS; the cookie is `HttpOnly`, `SameSite=Lax`, and gets the `Secure` flag automatically when the request arrived over HTTPS.

Failed sign-ins are rate limited in memory. Ten failures trip a per-client lockout that releases a minute after the most recent failure (every new failure re-arms it), and a global 30-failure budget backs the per-client one up: on a direct bind the `X-Forwarded-For` header is client-controlled, so rotating it cannot dodge the wall, while behind a proxy that strips or rewrites the header the per-client budget is the accurate one. The 429 answers before the token is validated, so a tripped lockout stops candidates from being tested rather than only slowing responses; a correct sign-in clears the client's own failure history, and `Authorization: Bearer` bypasses `/api/auth` entirely if a lockout ever gets in the way.

This is a deliberate availability trade-off: an attacker who keeps sending failures can keep the global wall armed indefinitely (one request per minute sustains it), which blocks browser sign-ins for as long as the attack lasts. The throttle wins over sign-in convenience on purpose — mid-session users keep working (the proxy gate checks the cookie, not the limiter), scripts and operators can authenticate with a `Bearer` header at any time, and the limiter state is per process, so restarting the server or rotating `FORGE_ACCESS_TOKEN` clears it immediately.

Also consider binding to `127.0.0.1` or filtering the port with a firewall when no remote access is needed. The scripts hardcode `-H 0.0.0.0` so the hosted preview works; to serve only the local machine, run the server directly with a loopback host:

```sh
bunx next dev -p 3000 -H 127.0.0.1   # development
bunx next start -p 3000 -H 127.0.0.1 # after bun run build
```

## Honest limits

Forge is a local development tool. Without `FORGE_ACCESS_TOKEN` it does not authenticate its own UI, and the bash sandbox is a blocklist, not a jail. Do not expose it to untrusted users. For multi-tenant isolation, put sessions in containers; every filesystem interaction already funnels through one module, so the swap is small.
