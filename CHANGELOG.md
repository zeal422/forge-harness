# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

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
