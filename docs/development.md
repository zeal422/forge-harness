# Development

## Commands

```bash
bun run dev          # Next.js dev server on 127.0.0.1:3000 (loopback only)
bun run dev:network  # All interfaces; requires FORGE_ACCESS_TOKEN
bun run build        # Production build
bun run start        # Production server on 127.0.0.1:3000
bun run typecheck    # tsc --noEmit (strict, noUncheckedIndexedAccess)
bun run lint         # ESLint 9 flat config
bun run format       # Prettier (tailwind plugin sorts classes)
bun run format:check # Prettier check
bun run doctor       # Environment checkup: toolchain vs pin, deps, browsers, config, gate, database
bun run credentials:rotate # Re-seal v2 credentials from FORGE_PREVIOUS_SECRET_KEY to FORGE_SECRET_KEY
bun run demo:seed    # Seed a finished demo agent session into the local database
bun run demo:screenshot # Screenshot the running UI (FORGE_BASE_URL, FORGE_SHOT_DIR)
bun run test         # Vitest run WITH coverage and enforced thresholds
bun run test:watch   # Vitest in watch mode
bun run e2e          # Playwright suite (starts a dev server if needed)
bun run verify       # architecture guard + typecheck + lint + format + tests
bun run check        # golden gate: verify + build  ← run before calling work done
```

`bun run doctor` also checks the reported Node version against `engines.node` (`>=22.16 <23 || >=24`, mirrored by `lib/runtime-support.ts`) and probes a fresh in-memory `DatabaseSync` for boolean `isTransaction`; `HarnessStore` fails fast with the same requirement before pragmas or migration when either check fails.

No commit hooks are installed in this tree. Run `bun run check` before committing.

## Review evidence

Reading code is inspection, not verification. A review report is not complete until it states:

- Scope: what was reviewed, including whether untracked files were included.
- Commands executed and results: exact commands with test counts, exit codes, or other observed outcomes.
- Findings with evidence: a reproduction, failing test, probe output, or exact trace. Unverified suspicions stay separate and are not called findings.
- Not run or not covered: tests, areas, or tools that were not executed.
- Pass status: complete or incomplete.

If no tests or probes were run, say "static inspection only, not executed" and attach no merge verdict. An interrupted pass is incomplete, not zero findings. A reviewer or orchestrator must not present an agent report as verified unless the transcript shows the executed commands and their results.

## Repo-local workflow skills

`AGENTS.md` points to plain Markdown workflow files under `skills/` (`team-workflow` and `release-prep`). An agent that reads `AGENTS.md` reads the matching file directly when the user explicitly asks for that workflow. Both files require user confirmation of the proposed workflow before any repository inspection, delegation, or edits. They need no provider-specific config or loader.

## Platform notes

Workspace file preview proves containment from the opened file descriptor via `/proc/self/fd`, which exists on Linux. On macOS and Windows the preview route refuses every read with a 400 by design (fail closed); chat, tools and the rest of the UI are unaffected, with skill-loading exceptions: runtime skill loading, supporting-file traversal, and custom slash command loading require readable `/proc/self/fd` (Linux), so on macOS and Windows skills and custom commands are rejected with a loader/config warning and are not loaded via path-only re-resolution. Workspace preview continues to fail closed there, and other tools/UI are unaffected.

## Deployment on Vercel (hybrid, ephemeral)

The same build runs on Vercel in a bounded hybrid mode. Local behavior is unchanged: detection (`lib/deploy-target.ts`) is `VERCEL` set to `1` with `VERCEL_ENV` not `development`, which only Vercel sets (enable system environment variables in the project settings, and select the Node.js runtime 22.16 or newer on the 22.x line, or 24 or newer; Node 23 lacks `DatabaseSync.isTransaction`).

- Storage defaults under the system temp directory (`forge-data` and `forge-workspaces`); explicit `HARNESS_DATA` and `HARNESS_WORKSPACES` still win. `/tmp` is up to 500 MB per instance, not shared across instances, and lost when the instance recycles, so sessions, stored credentials, permission rules, and workspace files are ephemeral there. Env-provided provider keys survive because they live in dashboard env, not the database.
- Permission mode is forced to `auto`: creation, a session update, an imported session, and the stored default permission mode are coerced to `auto`, non-auto run starts are refused with a 409, and `ask_user` is unavailable. Approvals, questions, steering, and aborts are process-local, so cross-instance follow-ups can refuse or 404.
- Project folders are unavailable: folder browsing and project creation or folder changes return 403 with a plain message, and sessions use scratch workspaces. See [projects](./projects.md).
- No build handshake or forced reload exists after an update: pre-update tabs keep their old JS and ignore `optionIds`. The questions route requires a nonempty `sessionId`, `callId`, and `interactionId` triple, so an old tab that omits identity fields gets a 400 and the question stays pending. Reload the tab before answering after an update. Because `ask_user` is disabled on Vercel, this applies to local and self-hosted deployments.
- Local runs are single-process and Vercel instances do not share a database file, so cross-process claiming on one file is not a supported deployment. Local reconciliation clears persisted `running` rows with no local run on that basis; a fresh owned row from a crashed process clears at the next send attempt rather than at boot.
- Session `updatedAt` advances strictly monotonically from each row's persisted previous value on every session-row and detail-visible write (session updates, claim and release, message appends and edits, tool-call writes, todos and stats, compaction, rewind cuts, and stale cleanup including interrupted-tool sessions). Stale checks treat timestamps more than about 5 seconds in the future as stale, so a backward clock jump cannot strand an abandoned claim. The client keeps a separate mode-ordering baseline from the displayed snapshot timestamp, retains observed server modes while a PATCH guard blocks seeding, and promotes them once the queue settles.
- Request bodies cap at 4,000,000 bytes on Vercel (messages and import), responses serialize through the closed budget in `lib/session-response.ts`: a payload that fits is returned untouched; while over budget images are omitted first; if still over, the newest 500 messages and 200 todos are kept, then oldest tool payloads, pending entries, and messages are truncated or dropped, long strings are capped at 4,000 chars, and a terminal shell keeps every field present with empty arrays. Exports stream bytes.
- Every API route pins `maxDuration` 300, which also keeps route configuration uniform for Vercel function grouping. Runs longer than the cap are killed mid-flight.
- Post-disconnect run survival assumes platform request cancellation stays disabled: this tree has no `vercel.json` enabling `supportsCancellation`, and enabling it lets Vercel terminate the function on disconnect even when application code ignores `request.signal`. Locally, reload, tab close, and session switch detach only; the claimed run continues until completion, Stop, or guarded DELETE (409 while it has not terminated on the handling instance, including a fresh persisted running claim within the 300-second age guard).
- The messages route heartbeat (`: ping` every 15 seconds, `X-Accel-Buffering: no`) already exists; confirm it reaches the browser on the preview deployment.
- OAuth pending flows live in the ephemeral database and can be lost between requests on different instances. BYOK keys from env are unaffected.

Deploy checklist:

1. Import the GitHub repo in Vercel. Select the Node.js runtime (22.16 or newer on the 22.x line, or 24 or newer; not 23) and enable system environment variables so `VERCEL` and `VERCEL_ENV` are exposed.
2. Set `FORGE_SECRET_KEY` (generate once, never rotate casually), `FORGE_ACCESS_TOKEN` (another long random value; effectively required on Vercel because non-loopback hosts are refused without it, including `/login` and `/api/auth`), `FORGE_TRUST_PROXY=1`, and at least one provider API key env var for the default provider (or `FORGE_DEFAULT_PROVIDER` plus its matching key). Leave `HARNESS_DB` unset. Set `HARNESS_DATA` and `HARNESS_WORKSPACES` only when not relying on the temp-directory defaults.
3. Publish, then smoke: sign in, create a session (it lands in `auto`), run one short shell task, and compare the `x-forge-boot-id` header on the create and send responses (identical means one warm instance served both; the header is also present on session-not-found responses). Confirm the database was created under the instance temp directory. Drive stored output past the response budget and confirm GET returns trimmed valid JSON while both exports stream complete bodies. Revisit after an idle gap to confirm the ephemeral reset.
4. Grouping evidence when needed: inspect the preview deployment through the deployment API and record the actual payload fields before claiming any route-to-function join. If that join is unavailable, run `vercel build` locally, inspect `.vercel/output` routing, then deploy that exact output with `vercel deploy --prebuilt` and inspect it as that deployment's artifact. A detached local build is not evidence about an existing deployment. If routes still split and sessions are not found across routes, stop and decide between uniform function configuration and a persistent-database plan before shipping.
5. Set the GitHub repo Website field to the deployment URL and publish the release after the smoke passes.

## Secret redaction

Tool output is redacted before it is stored, displayed or sent to the model (`lib/security/redact.ts`). The redactor masks credential-shaped values (provider key prefixes such as `sk-...`, `gsk_...`, `AIza...`, `ghp_...`, `xox...-`, AWS `AKIA...`, JWTs, bearer/basic credentials, and assignments to secret-named keys such as `OPENAI_API_KEY=...`, `"apiKey": "..."`, `DB_PASSWORD=...`) plus every configured secret value exactly: provider env keys (read dynamically from the preset catalog), `FORGE_ACCESS_TOKEN`, `FORGE_SECRET_KEY` and stored provider credentials, refreshed during the run on a short TTL. The one exemption is `read_file`, and even that is lost for credential-shaped files such as `.env` or key files: their output is redacted like everything else. Private-key blocks (PEM, OpenSSH and PGP armor) mask as whole blocks in any output, credential-file reads also mask bare long hex values, structured data masks values under credential-named fields whole, and tool arguments are redacted before persistence, events, approval payloads and hook payloads, with the secret set refreshed after approval and hook waits.

Scope details that keep the guarantee airtight:

- Shape redaction inside `runBash` is unconditional. Stdout, stderr and the persisted log file are masked even when no secrets are configured, because the log file is never re-processed downstream.
- Hook payloads use redacted argument copies, and `postToolUse` output is redacted from the full tool output before the 60k truncation (never from the already-truncated text, which could split a secret at the head or tail boundary). The ordinary `read_file` exemption is unchanged for transcripts, events, and history; only the hook payload gains this redaction. Credential-path argument copies mask every assignment value, including diff-prefixed lines, while the executing tool and permission evaluation keep the originals.
- Interactive and pending surfaces redact at emission or listing: `question` and `question_answered` events, pending-question listings, `subagent_log` messages (background starts carry the real tool call id), `todo_update` events and persisted session todos (in-run prompt todos stay raw), and compaction summaries. The automatic compaction emit redacts the full pre-8,000 summary before its 4,000 slice while the in-run history candidate keeps the raw 8,000 slice; manual compaction redacts before the 8,000 cap and persists only the redacted summary, and its summarizer request carries a copy with every message content redacted. Raw inputs still reach `askUser` and the subagent runner.
- Stored rows redact on copies at serialization and rebuild time: session detail, session list, PATCH, rewind, and import responses, JSON and markdown exports, and provider-facing history rebuilds mask stored titles, system prompts, todos, every message body (user, assistant, and system), `meta.error` strings, and tool-call arguments and applicable results, including v0.2.0 rows whose arguments were persisted raw. Assistant and context-summary bodies additionally get the opt-in incomplete-tail guard (context summaries unwrap before the closing tag so a slice-end tail masks); ordinary user and system bodies stay on standard redaction so internal URLs and prose survive. Exempt ordinary `read_file` copies keep their exemption except complete URL userinfo passwords, which mask narrowly on result and data strings. Stored rows are never mutated, the ordinary `read_file` exemption is mirrored through one shared helper, and the credential flag derives conservatively from any of `data.path`, `data.file_path`, `args.path`, or `args.file_path` so inconsistent imported metadata cannot downgrade masking. Retention is process-local: a custom-shaped secret rotated out before a restart can still surface in legacy rows after restart until overwritten or deleted, while shape redaction and new writes stay clean.
- The pure shape redactor lives in `lib/security/redact-shapes.ts` and masks complete URL userinfo passwords on every string it processes. `redactIncompleteCredentialTail` (`lib/security/redact-incomplete-tail.ts`) is an explicit opt-in pass at assistant boundaries only (normal and aborted assistant output before persistence and emission, assistant and context-summary read copies and history, the displayed 4,000-character automatic compaction event and manual 8,000-character persisted summary after slicing, and the client `assistant_end` and terminal flush). Server calls pass collected secrets so truncated configured-secret prefixes of at least 6 characters mask too (shorter prefixes stay visible by design); client calls are shape-only because the browser has no secret list. The automatic in-memory 8,000-character provider summary candidate is intentionally unchanged. Unclosed domain-with-port authority tails fail closed at assistant boundaries (for example `https://user:1234`), while `localhost`, canonical IPv4, bracketed IPv6, and path/query/fragment-closed authorities stay readable, including when sentence punctuation or a closing delimiter follows the port.
- The client SSE backstop sanitizes each event once at intake (`lib/client/run-event-redaction.ts`) before proof marks, toasts, or state. `text_delta` frames withhold in a `StreamIntakeState` buffer and materialize only as sanitized whole content at `assistant_end` or a terminal flush, so a secret split across frames never renders partially. Structural ids copy byte-for-byte (provider-originated ids are trusted protocol identifiers, so tests prove preservation, not that a real secret cannot occur in an id; server-owned opaque id remapping is the long-term option if that threat model matters). The client `tool_result` pass receives `output` and `data` but never the original tool arguments, so credential context derives from `data` path fields only and the server stays authoritative for argument context. Setup-phase logs carry no instance id and stay in separate `setupLogs` state, never rendered on tool cards.
- Fatal error text and `meta.error` redact once at construction in the loop catch, both session-runner catches, the messages-route catch, and manual compaction client creation. Benign error messages contain no matches and stay byte-identical.
- Question selection uses stable server-side `optionIds` parallel to redacted labels in events and pending listings. `/api/questions` maps only a matching `optionId` back to the raw pending option; missing, unknown, or malformed IDs resolve the literal submitted answer and never map a display label to a raw option, and free-text answers omit the ID. Options are capped at 8,000 chars at creation. The registry enforces the 8,000-char limit on literal answers only after ID lookup fails, with exact expanded display labels (captured at emission, issued by a listing, or under current secrets, for old tabs) exempt up to the 100,000-char transport max under the 1 MB body cap, and a too-long rejection leaves the question pending. `collectConfiguredSecrets` retains observed values for the process lifetime, so a question created while a secret was configured stays masked in listings after rotation, provided the live guarded getter was invoked at emission (the production wrapper does this). Malformed or throwing getters fall back to that retained collector set, and subagent logs keep a caller-owned union across start and finish emissions.
- The forge.json setup phase, subagent loops and late background subagent results never pass the tool choke point either, so they redact with the same helper and the same refreshed secret set (display forms only; raw commands still execute).
- Digit-only assignment values under known token counter/expiry shapes pass through: `access_token_expires_at: 1734023456` or `max_tokens: 12800000` are timestamps and counters, not credentials. Keys that name real secrets (`password`, `secret`, `api_key`) stay masked even when the value is digits only, as do digit values under other token-named keys.
- Fake-secret tests live in `tests/security-redact.test.ts`; the runner-level paths are covered in `tests/agent/session-runner-features.test.ts`.

## Coverage policy: 98% gates with working-target headroom

`vitest.config.mts` sets global thresholds on all four metrics:

```mts
coverage: {
  provider: 'v8',
  include: ['lib/**/*.ts'],
  thresholds: { lines: 98, functions: 98, branches: 98, statements: 98 },
}
```

- `bun run test` runs with `--coverage`, so every verify fails below 98%. Merging code that lowers coverage means touching the config deliberately.
- Type-only modules (`types.ts`) and declarations are excluded from the measurement.
- Last full verification measured 98.92% statements / 98.14% branches / 99.11% functions / 99.21% lines across `lib/`, with 1865 tests passing. Every metric clears the 98% gates with headroom (branches by 8 covered branches, functions by 10), so treat a small coverage dip as a real failure to fix, not noise to wave through.
- When adding a feature, add tests for it in the same change; if a new branch is genuinely unreachable, prefer refactoring over weakening the threshold.
- `tests/setup.ts` points `HARNESS_DATA` at a throwaway per-worker directory, so a stray `getStore()` default never opens the real on-disk database under `data/` and parallel workers cannot fight each other for one file. Tests that need a specific location set `HARNESS_DATA` (or `HARNESS_DB`) themselves; `resetStoreForTests()` closes the store it drops, so leaked connections and their OAuth sweepers do not pile up inside a worker.
- Recurring validated bug classes get deterministic seeded invariant tests on the shared helper or state machine, on top of the example regression: `tests/security-redaction-invariants.test.ts` (graph/JSON preservation, masking matrix, idempotence), `tests/client/prompt-evidence-invariants.test.ts` (evidence completeness, judge/allocator agreement), and `tests/client/session-mode-invariants.test.ts` (queue, freshness, clamp, monotonicity). Cross-handoff fields get compile-time exhaustive fixtures plus runtime preservation checks with distinct non-default values, and runtime claims are enforced by one contract constant in `lib/runtime-support.ts` pinned to `engines.node`, fail-fast guards, doctor diagnostics, and the matrix in `tests/runtime-support.test.ts`.

## Architecture guard

`bun run check:architecture` runs as part of `verify` and fails the build when a file outgrows its budget or a boundary is crossed:

- `lib/**` and `components/**` are capped at 450 lines; `app/**` routes at 300. When a file hits the cap, split it by responsibility (see `lib/db/`, `lib/agent/llm/` and `components/app-shell/` for the pattern) instead of raising the budget.
- Code under `lib/` may not import from `components/`: server modules stay render-free and client-safe modules stay explicit.
- Tracked files that look like secrets fail the guard.
- CJK characters are rejected in `lib/`, `components/`, `app/`, `tests/` and `docs/`; the repository is English-only.

Provider breadth has its own contract: `tests/providers/registry-contract.test.ts` calls `validateProviderPresets()` and fails on duplicate ids or env keys, a `defaultModel` missing from `models`, OAuth advertised without a flow, malformed endpoints, or auth requirements with no credential source. Adding a provider means adding data; the contract catches copy/paste rot before it ships.

## Build tracing

`bun run build` is clean: it emits no warnings. The per-session workspace scanner (`lib/workspace.ts`) and the prompt-file loader (`lib/agent/prompts.ts`) read runtime-resolved paths (per-session directories and project instruction and lessons files), which must never be bundled into a standalone deploy's trace, so those call sites carry `/*turbopackIgnore: true*/` markers. The markers are deliberate: they exclude runtime data areas from the output, not code. If a tracing warning reappears, treat it as a real finding. Either a new runtime-data access that needs the same marker, or a genuinely static path that Turbopack failed to scope.

## Test layout

| Location                                                                       | Covers                                                                                                                                                                                             |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/tools/*.test.ts`                                                        | fs tools (incl. symlink escapes, binaries), bash (timeouts, blocklist), search, web (private-URL refusal), interactive                                                                             |
| `tests/agent/*.test.ts`                                                        | permission matrix, compaction, the full loop (approvals, questions, todos, subagents, turn limits, abort), LLM adapters (SSE parsing, retries, aborts, error bodies), run registry, session runner |
| `tests/providers/*.test.ts`                                                    | registry presets + catalog contract, credential resolution, OAuth flow (PKCE, exchange, refresh), crypto round-trip, LLM factory wiring                                                            |
| `tests/db*.test.ts`                                                            | SQLite store: sessions, messages, tool calls, todos, stats, stale-run cleanup, provider credentials                                                                                                |
| `tests/client/*.test.ts`                                                       | SSE helpers, transcript patching, run-event reducer, slash-command execution, polling acceptance, pure mode state machine, client SSE redaction                                                    |
| `tests/api-*.test.ts`                                                          | Route contracts at the root: mode persistence and run-claim ordering, message disconnect and guarded delete, approval/question session and interaction scoping, compact serialization              |
| `tests/db-session-timestamps.test.ts`                                          | Strictly monotonic per-session `updatedAt` under frozen and backward-jumped clocks                                                                                                                 |
| `tests/security-redaction-invariants.test.ts`, `tests/runtime-support.test.ts` | Seeded redaction invariants; engines/SQLite runtime contract matrix                                                                                                                                |

LLM behaviour is tested with scripted `LLMClient` fakes (`ScriptedLLM`, `SlowLLM`) and mocked `fetch` responses. Unit tests touch no network.

## Playwright e2e

`e2e/app.spec.ts` and `e2e/vercel-mode.spec.ts` run against the real Next.js server (started automatically by `playwright.config.ts` with isolated `HARNESS_DATA`/`HARNESS_WORKSPACES` under `.tmp-e2e-*`, so e2e never touches real data) while backend streams are mocked with `page.route`:

1. Streams a mocked agent run and asserts the timeline renders.
2. Tool card flows (bash output, diffs).
3. Approval flow (allow once / always) and question flow.
4. Subagent logs.
5. Todo panel from `todo_update` events.
6. Abort from the composer.
7. Session switching, deletion, transcript export.
8. Settings window with the provider catalog (master-detail), plus persisted model defaults and runtime diagnostics (`e2e/settings.spec.ts`).
9. Accent-colour assertion for dropdown selections (lime `rgb(198, 242, 78)`).
10. Visual baselines and accessibility (`e2e/visual.spec.ts`): screenshot comparisons of the main chat region at desktop and narrow widths plus an axe scan asserting zero violations on both. The screenshots are region shots on purpose. A full-page element mask would paint the masked area solid magenta (Playwright's default), and one such shot shared as evidence read like a broken pink sidebar. The spec also asserts the Sessions sidebar renders real content, so a blank or solid-fill aside fails e2e instead of a user.
11. Run transparency (`e2e/transparency.spec.ts`): context meter, per-tool timing rollups, cost honesty (no invented `$0.00` when usage was never reported) and the compacted-context card, re-read from the store after a reload.
12. Vercel mode (`e2e/vercel-mode.spec.ts`): hosted body-limit image refusal at the 4 MB cap with the legacy per-image rules kept locally, and create-then-send carrying the adopted `auto` mode.
13. Mode persistence (`e2e/mode-persistence.spec.ts`): idle switch persists across reload, failed PATCH rolls back with a toast, send waits for a held PATCH and posts the settled mode, `/mode` persists.
14. Pending reload (`e2e/pending-reload.spec.ts`): a question asked over SSE rehydrates after reload from detail pending and answers with the right session, call, and interaction ids.
15. Client redaction (`e2e/client-redaction.spec.ts`): split `text_delta` secrets never render, a real tool card reaches awaiting-approval with credential-shaped ids preserved, and bare tails mask at `assistant_end` and terminal flush.
16. Compaction feedback (`e2e/compaction-feedback.spec.ts`): fallback warning toast versus the normal model-summary success toast for `/compact`.
17. Approval feedback (`e2e/approval-feedback.spec.ts`): saved-rule confirmation, generic confirmation, failed-save warning, and keep-or-clear card behavior per response and 404 code.
18. Focus indicators (`e2e/focus-indicators.spec.ts`): visible focus rings on the sidebar search and providers API key wrappers, plus an axe scan.
19. Projects (`e2e/projects.spec.ts`): add a project by path and by folder browsing, start a grouped session inside it with real files in the Files tab, change its folder, filtered and scratch new-session flows, and session delete plus unregister leaving the folder intact.

Because the mocked SSE body EOFs immediately, the shell re-syncs from `GET /api/sessions/:id`. The mocks must model the server's final state in the detail route (status, messages and todos).

Playwright expects Chromium. If the bundled revision is unavailable, point `PLAYWRIGHT_EXECUTABLE_PATH` at an existing Chromium binary. Set `PLAYWRIGHT_SKIP_WEBSERVER=1` to run against a server you started yourself instead of the managed one, and `PLAYWRIGHT_REUSE_SERVER=1` to reuse a server already on port 3000 (the default is a fresh managed server whose launch command resets the disposable `.tmp-e2e-*` data directories before the server starts, because instrumentation opens the store at boot, and teardown removes them after the managed server stops; against an externally managed server, cleanup is skipped because that server may hold the storage open).

When a screenshot looks broken in a way the code cannot explain, separate the app from the evidence pipeline before changing anything: `node scripts/diagnostics/sidebar-truth.mjs` boots the real server against a fresh data directory and saves an unmasked full-UI shot to `artifacts/`. The same rule protects verify itself: vitest caches transforms, and a stale cache once made impossible assertions pass. If a verify result contradicts the code you are looking at, `rm -rf node_modules/.vite` and re-run before drawing conclusions.

## Local gates

No CI workflow is present in this tree. Before committing, run `bun run check` locally, plus `bun run e2e` for user-visible changes.

## Configuration

| Variable                                                                                            | Default                                | Description                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HARNESS_DATA`                                                                                      | `./data` (tmpdir on Vercel)            | SQLite database, bash logs and the generated `.secret` key file.                                                                                                                                                                                                           |
| `HARNESS_DB`                                                                                        | `./data/harness.db` (tmpdir on Vercel) | SQLite path.                                                                                                                                                                                                                                                               |
| `HARNESS_WORKSPACES`                                                                                | `./workspaces` (tmpdir on Vercel)      | One subdirectory per session.                                                                                                                                                                                                                                              |
| `HARNESS_MODELS`                                                                                    | `glm-4-plus`                           | Comma-separated model choices in the UI.                                                                                                                                                                                                                                   |
| `HARNESS_MODEL`                                                                                     | first model                            | Default model for new sessions.                                                                                                                                                                                                                                            |
| `HARNESS_THINKING`                                                                                  | `disabled`                             | `enabled` requests Z.AI model thinking.                                                                                                                                                                                                                                    |
| `FORGE_SECRET_KEY`                                                                                  | generated file                         | Master secret for credential encryption (see providers docs).                                                                                                                                                                                                              |
| `FORGE_PREVIOUS_SECRET_KEY`                                                                         | -                                      | Previous secret used by credential rotation to open current rows.                                                                                                                                                                                                          |
| `FORGE_ACCESS_TOKEN`                                                                                | -                                      | Enables the sign-in gate for pages and API requests. Effectively required on Vercel: non-loopback hosts are refused without it.                                                                                                                                            |
| `FORGE_TRUST_PROXY`                                                                                 | off                                    | When `1`/`true`, trusts `X-Forwarded-*` headers: segments login failure budgets per client and honors forwarded host/proto for the same-origin check and OAuth redirect_uris. Keep off unless a reverse proxy overwrites the headers; on a direct bind they are spoofable. |
| `FORGE_OLLAMA_BASE_URL`                                                                             | `127.0.0.1:11434/v1`                   | Ollama endpoint.                                                                                                                                                                                                                                                           |
| `FORGE_CUSTOM_BASE_URL`                                                                             | `127.0.0.1:8000/v1`                    | Custom OpenAI-compatible endpoint.                                                                                                                                                                                                                                         |
| `FORGE_CUSTOM_API_KEY`                                                                              | -                                      | Optional bearer key for the custom endpoint.                                                                                                                                                                                                                               |
| `FORGE_<ID>_BASE_URL`                                                                               | -                                      | Regional endpoint or proxy override for any provider preset.                                                                                                                                                                                                               |
| `FORGE_CUSTOM_MODELS`                                                                               | `gpt-4o-mini`                          | Comma-separated models for the custom endpoint.                                                                                                                                                                                                                            |
| `FORGE_ANTHROPIC_OAUTH_CLIENT_ID`                                                                   | -                                      | Enables the Anthropic OAuth button when set.                                                                                                                                                                                                                               |
| `FORGE_ANTHROPIC_OAUTH_CLIENT_SECRET`                                                               | -                                      | Optional confidential client secret.                                                                                                                                                                                                                                       |
| `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY` / `GROQ_API_KEY` | -                                      | Per-provider environment fallbacks.                                                                                                                                                                                                                                        |
| `FORGE_DEFAULT_PROVIDER`                                                                            | first preset                           | Default provider preset fallback reported by `GET /api/config`; a stored Settings default (Settings > Models) wins over it.                                                                                                                                                |
| `VERCEL`                                                                                            | unset locally                          | Platform-provided (`1`) when system environment variables are enabled; the hybrid predicate also requires `VERCEL_ENV` not to be `development`.                                                                                                                            |
| `VERCEL_ENV`                                                                                        | unset locally                          | Platform-provided `production`, `preview`, or `development`.                                                                                                                                                                                                               |
| `PLAYWRIGHT_SKIP_WEBSERVER`                                                                         | unset                                  | Tests only. Skips the Playwright-managed server so the suite runs against a server you started yourself. E2E data cleanup is skipped for that external server.                                                                                                             |
| `PLAYWRIGHT_REUSE_SERVER`                                                                           | unset                                  | Tests only. Set to `1` to reuse a server already listening on port 3000 instead of starting a fresh managed one. E2E data cleanup is skipped for that external server.                                                                                                     |

## Conventions

- TypeScript strict mode everywhere (`noUncheckedIndexedAccess`); no non-null assertions except after explicit checks.
- Server code never imports browser code; all `fetch`-from-the-browser goes through `lib/client`.
- UI text and code comments in English; the accent palette lives in `app/globals.css` (`--color-lime: #c6f24e`).
- Every new API route validates input with zod and returns `{ error }` with a proper status code.
