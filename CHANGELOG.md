# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.1.6] - 2026-12-14

### Fixed

- RunPanel system prompt edits persist on the second save: clearing or reverting a saved prompt now sends the field instead of comparing against the mount-time baseline.
- Schema version 2. Existing databases back up once on upgrade; for databases still on the old shape that backup precedes the `run_owner` migration, while databases already opened by 0.1.5 (which added the column under version 1) back up before the version stamp catches up. Health reports `schemaVersion: 2` and `schemaApplied: 2` after the upgrade.
- RunPanel edits made while a save is in flight keep their unsaved state instead of being marked saved when the earlier save resolves.
- Empty or whitespace-only compaction summaries fall back to the deterministic summary note instead of replacing older history with an empty summary.
- A generated credential key is persisted after a lost startup race instead of existing only in memory, and sealing now refuses to proceed when that persistence fails.
- An existing credential key file that does not contain a valid key is refused instead of being overwritten or regenerated. Delete the invalid `.secret` file to generate a new key; credentials sealed under the lost key stay unreadable.
- MCP stdio clients reject pending requests when the server stdin errors instead of letting the stream exception surface uncaught, and disposal still terminates the child process after a stdin failure closed the client.
- RunPanel settings stay consistent: Reload resyncs the form fields from the server, saving is disabled while a run is active, and every field compares against a local baseline (like the prompt already did) so a failed refresh cannot resend unchanged fields.
- `fetch_url` refuses IPv4-embedded IPv6 literals whose embedded address is private (IPv4-compatible and well-known NAT64 forms) and local-use NAT64 translation prefixes, while public well-known NAT64 destinations stay allowed for DNS64 networks.
- Grep reports when the 5,000-file walk budget stops the scan short instead of implying the whole tree was searched.
- A send that fails before anything is persisted now shows the run error on the empty-session screen and restores the draft into the composer instead of losing the message.
- Composer drafts are scoped per session, session detail load failures show a retryable alert instead of an empty state, and sidebar session deletion asks for confirmation.
- The rewind menu opens downward near the top of the viewport and clamps horizontally, the mobile drawer closes on Escape, and the send button keeps its full tap target at narrow widths.
- An empty or short session compacts as a graceful no-op without resolving provider credentials, whitespace-only session titles are rejected and padded titles stored trimmed, and binary workspace previews show their error outside the copyable file content.
- The login page redirects home when the access gate is off, and the providers modal gained dialog semantics, focus management, labelled API key inputs, live error regions, and an explanation when OAuth is not configured for a provider.
- Steering a running session keeps attached images for the next message with a notice instead of dropping them, RunPanel Save re-disables when edits are reverted to saved values, changing the RunPanel provider resets an incompatible model, and Reload asks before discarding unsaved edits.

### Tests and docs

- Coverage thresholds raised from 96% to 98% on all four metrics, landing at 99.31% statements, 99.35% branches, 99.04% functions, and 99.51% lines across `lib/` with 1081 tests passing.
- E2E runs start a fresh managed server by default, with per-run storage directories cleaned before launch and by a deferred teardown cleaner after the server stops. `PLAYWRIGHT_REUSE_SERVER=1` reuses a server already on port 3000, and `PLAYWRIGHT_SKIP_WEBSERVER=1` runs against a server started outside Playwright.

## [0.1.5] - 2026-12-13

### Added

- Vercel hybrid mode: the same build runs on Vercel with storage defaults under the system temp directory, a 300-second duration pinned on every API route, and a per-instance boot identifier stamped on responses for cross-instance diagnosis. Detection lives in `lib/deploy-target.ts` and local behavior is unchanged when the predicate is false.
- Effective request-body limits on Vercel (messages and import capped at the conservative 4,000,000-byte budget, import returning 413 there while local format and size behavior is preserved), exposed through `GET /api/config` and enforced in the composer image budget only under the predicate.
- A closed-budget session serializer for Vercel responses: GET, PATCH, rewind, import, and session-list payloads serialize at or under 4,000,000 bytes by construction (while over budget, the newest 500 messages and 200 todos are kept), and exports stream encoded bytes instead of one buffered response.
- Deployment documentation for the ephemeral contract, plus `VERCEL`, `VERCEL_ENV`, and `FORGE_DEFAULT_PROVIDER` in the environment tables.

### Changed

- Bash output logs now derive from the run's data directory (threaded through the bash tool and the setup phase, with the resolved data dir as fallback) instead of an env-or-cwd expression that ignored both.

### Security

- Vercel mode is auto-only: creation, update, and import coerce sessions to `auto`, non-auto run starts are refused, `ask_user` is unavailable, cross-instance steering conflicts fail loudly instead of forking a run, and the client adopts the server-coerced mode so the first send carries it. The bubblewrap probe is skipped on Vercel in favor of the existing software-sandbox fallback warning.

### Tests and docs

- New unit, route, and e2e coverage for the deployment predicate, storage roots, bash log placement, route durations, boot-id headers, body limits, import slices and force-auto, auto-only gates, and the response budget, including a dedicated `e2e/vercel-mode.spec.ts`.

## [0.1.0] - 2026-12-12

### Added

- Streaming agent loop over SSE with text deltas, tool calls, approvals, questions, token usage, cost estimates, steering messages, and run completion events.
- Twelve built-in tools plus MCP servers from `forge.json`, custom Markdown subagents, image attachments, mid-run steering, and background subagents with results injected at the next turn boundary.
- Permission modes with scoped always-allow rules, approvals with comments, HTTP hooks, persisted history compaction, snapshot capture, and rewind of code, conversation, or both.
- SQLite persistence for sessions, messages, tool calls, diffs, usage, todos, permission rules, snapshots, credentials, pending OAuth flows, and bash output retention.
- Multi-provider BYOK and OAuth support across the preset catalog, including Anthropic OAuth, encrypted credentials, connection tests, model health, and credential rotation.
- Session export and import, a context meter, per-run and per-tool statistics in the UI, secret redaction for tool output, a doctor command, expanded health reporting, and pre-migration database backups.
- Accessibility checks and visual baselines in the Playwright suite.
- Project instruction loading now includes the workspace `LESSONS.md` log in every run system prompt, under its own 8KB cap keeping the newest entries when truncated and independently of any instruction file, so recorded failure modes reach future agents without manual attaching. The instruction file cap is now 16KB, so full rule files load instead of losing whole sections to an 8KB mid-file cut.
- `bun run check` golden gate combining verify and the production build in one command, named in `AGENTS.md` as the required gate before work is called done.

### Changed

- Default dev and start serving binds to loopback only. Network serving uses the explicit network commands and refuses to start without `FORGE_ACCESS_TOKEN`.
- Provider keys are supplied in the Providers panel or through documented environment variables, and web search uses the configured key.
- Visual baselines are maintained on this development machine and the visual test waits for fonts, settled context state, and a still frame before capture.
- Committing guidance in `AGENTS.md` and the docs now names `bun run check` as the golden gate and the before-commit command.

### Fixed

- Legacy file-key credentials remain readable after an env secret is configured later.
- The generated `.secret` key file is blocked from bash reads.
- Doctor tests no longer depend on the host Bun version matching the project pin.
- Stream timer fakes no longer enqueue into closed controllers after abort or completion.
- `fetch_url` connections now dial only DNS-validated public addresses, closing a rebinding window between validation and connect. Redirect hops resolve and pin fresh addresses.
- `fetch_url` decodes gzip, deflate, and Brotli response bodies, with the size limit applied to decoded bytes.
- Credential-shaped file reads now mask every assignment value in `.env` style files, covering generic key names and credential-bearing URLs that shape patterns miss when those secrets were never configured, including quoted values spanning multiple lines.
- Quoted assignment masking is escape-aware and uncapped: values containing escaped quotes or exceeding the former scan limit mask fully through their closing quote, and unterminated quoted values mask to end of input instead of falling back to bare-token handling.
- The bash credential blocklist now catches attached output redirections such as `cat data/.secret>/dev/stdout` and attached input redirections such as `cat<.secret`.
- Lessons log truncation keeps the first retained line when the byte cut lands exactly on a line boundary instead of discarding a complete entry line.

### Removed

- Removed the old platform SDK and implicit platform config integration. Provider keys come only from the store or documented environment variables.
- Removed builder-era folders and one-off scripts that were not part of the harness runtime, tests, or documented operations.
- Disabled generated Next.js agent blocks in favor of the human-maintained `AGENTS.md`.
- Removed the inert Husky and lint-staged setup (dependencies, prepare script, config, and generated hook folder). No hooks were ever wired; lint and format checks run whole-repo inside `bun run check`.

### Security

- Credentials are encrypted at rest with AES-256-GCM. Env-secret credentials use scrypt with a per-credential salt, and rotation is available through `bun run credentials:rotate`.
- Tool output is redacted before storage, display, or model delivery, including credential-shaped files read explicitly.
- Workspace paths stay contained inside the session workspace. Bash goes through blocklist, classifier, permission, and optional sandbox policy checks.
- URL fetching validates literal addresses, DNS answers, redirects, content type, size, and time.
- The sign-in gate now refuses non-loopback hosts when no token is configured, segments login budgets by forwarded address only when proxy trust is enabled, and resets a lockout bucket after the lockout is served.
- Security headers are emitted for app responses.

### Tests and docs

- Vitest remains gated by the thresholds in `vitest.config.mts`, currently 96 percent for statements, branches, functions, and lines across `lib/`.
- Playwright covers streamed runs, tool cards, approvals, questions, todos, steering, aborts, session switching and deletion, transcript export, the providers modal, transparency, accessibility, and visual baselines.
- Added `AGENTS.md` agent rules, this changelog, a lessons log, and a docs-drift test for structural facts shared by code and documentation. The release suite is 70 files and 875 tests, with coverage at 98.3 percent statements, 96.2 percent branches, 97.8 percent functions, and 99.0 percent lines.
