# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.1.8] - 2026-12-15

### Fixed

- Polling persistence matches the pending prompt by position with attachment-aware comparison, so repeated prompts and empty-content image sends cannot borrow another message's evidence.
- Discard confirmations are one-shot per edit set: spent on commit and forgotten on load failure, any declined prompt, session change, or superseded switch, so later switches always ask again for new edits.
- Failed-send payloads queue per session and settle by submission id: verdicts land in their originating scope after switches and round trips, guard rejections settle synchronously without publishing an unkeyed verdict, and prompt proof alone never settles a live run. A still-running or missing resync snapshot defers the verdict to polling plus a detached per-submission watch (immune to new sends, switches, and reloads, settling from settled-transcript evidence), and a still-running snapshot rejoins a UI the lost stream flipped to error instead of freezing it there. Persistence is judged against send-time anchors and identical-prompt counts, so a repeated prompt cannot borrow an older copy's evidence, and ambiguous steering acceptances (abort or transport loss) wait for terminal evidence instead of restoring against a possibly queued message. An aborted completion counts as persistence proof only when run_started proved the prompt was appended, and deferred verdicts share one fetch loop per session that allocates persisted copies in submission order within each submission's own prior boundary so identical sends cannot both claim one copy or claim a copy predating them, and a watch with no observed snapshot never settles blind.
- Slash commands settle their restore records explicitly (locally silent, guard rejections still restore, /init through its own submission) instead of leaving stale records for a later error to resurrect, and queued steering is delivered as a further turn or persisted to the transcript before a run finishes instead of vanishing with the run.
- Image-only Enter during an active run is blocked with attachments kept, instead of posting an empty steer that cleared them into a rejected request.
- Restored images, local adds, and removes share one ref-synced merge path enforcing count and byte budgets on the merged list; dropped-image warnings are stored per scope. Deletes run under an in-flight lock (submits, switches including same-session refresh, creation, RunPanel save and reload, and concurrent deletes wait), only a confirmed server delete purges drafts, attachments, warnings, and pending records, resolution is judged against the latest selection with functional list updates and tombstoned ids filtered from every session-list write and replacement choice, and drafts restored during a creation window adopt into the created session under the same image budgets as ordinary restores.
- Steering that escalates to a fresh SSE run follows the main fresh-run lifecycle: polling cleared, run-scoped UI cleared, per-send proof, resync and verdict settled in a guarded finally, text restored only on an unpersisted verdict, and stale responses reconciled read-only without touching shared state, aborting the newer server run, or stranding their submission. The steering request controller detaches on acceptance so later steers and Stop cannot abort a live accepted stream, and aborted still-unaccepted requests settle from transcript evidence.
- Stream settlement is tracked per session, per send sequence, and per submission: resync ownership is checked before any mutation, proof is keyed to its owning send, events from superseded streams are discarded before state or proof mutation, and switching sessions aborts the previous stream.
- Stop bumps the run generation, guards both of its writes with it, restarts polling when the abort is unconfirmed, and a stale stop snapshot cannot overwrite a newer run. An aborted transition no longer consumes the pending record before the finalizer's persistence verdict, so a prompt stopped before the server appended it still restores.
- Submits during any pending load (switch, boot, refresh, delete replacement, creation) are rejected with the draft restored, pending switches are invalidated when superseded, and deleting a session tombstones only its own in-flight loads without canceling unrelated switches.
- Loads, settings refreshes, and rewinds share generation and content-revision guards so stale snapshots cannot overwrite newer transcripts or runs; overlapping refreshes and rewinds apply newest-only, and a stale rewind reconciles through the guarded load path deferred over a pending switch.
- Provider OAuth actions are disabled while any flow is pending without showing progress on untouched providers, the flow is bound to its modal opening generation, cleanup closes the popup, a blocked popup reports why, save is guarded during flows, and Test, Save, and Connect buttons carry provider-specific labels.
- Drawer state resets when the viewport crosses to desktop widths, the sessions drawer closes only after an accepted switch or creation, and the breakpoint hook initializes synchronously so the desktop workspace fetch is not delayed a render.
- Server abort from a stream disconnect is scoped to the run that claimed the session (and never fires before a claim exists), already-aborted request signals cannot leave a headless run claimed, steering into an aborted still-unwinding run is refused, and compaction summarizes and drops one shared raw-message window, refuses to write while a run is active or when the summarized boundary went stale (concurrent compaction, rewind, or append), reports the refusal with zero savings instead of success, an already-aborted request signal claims no run, runs no setup, and persists no orphan prompt, and session detail reads never reconcile a locally active run to error.
- Race tests use held-request and notification barriers instead of fixed delays, the login loop test uses a normalization-dependent target, rewind focus restoration is covered on both paths, and guard tests were verified to fail with their guards removed.
- A `/init` send that defers to a verdict watch keeps its restore record until the watch settles: the slash finally no longer preempts a delegated stream verdict, so a non-persisted `/init` restores its text and attachments instead of being silently discarded.
- Compaction reads, validates, and deletes in the same message order `getSession` returns, deleting dropped rows by explicit id instead of a rowid range, so a second `/compact` on the same session summarizes the next window instead of refusing as changed, and a session deleted during summarization reports as missing instead of changed.
- Polling applies the fetched transcript after an aborted run state, so a failed post-stop detail fetch no longer leaves the pre-stop partial transcript on screen when polling recovers it.
- Terminal detail applications (stop, polling abort recovery, and polling settlement) clear the streaming message id and pending approval and question state, so a stopped or polling-settled partial answer no longer renders with a streaming cursor or hides its usage metadata.
- A visible session under deferred-verdict recovery fetches its detail once per tick instead of twice: the UI poller delivers each snapshot to the session's watches and the standalone watcher loop stands down while the poller owns the session.
- Attachments added (or removed and reattached) during session creation adopt into the created session by entry identity rather than name-and-data keys, so an identical copy of an already attached file follows the creation-window delta instead of staying behind in the old draft.
- Slash commands keep attached images in the composer like steering does, with a text-only notice, instead of clearing them into a silently settled record: local commands never consumed them and `/init` sends text only, so attachments now survive both, and a failed `/init` restores its text without duplicating them.
- Queued steering no longer settles as persisted on the queue acknowledgement alone: its verdict defers to terminal transcript evidence like ambiguous steering, so a steer whose server-side persistence fails restores its text into the composer, and the finish sweep logs failed leftover inserts (and claim releases) instead of swallowing them.
- A queued steer with the same text as the in-flight main prompt no longer borrows the main copy as its own persistence evidence: steer evidence now counts still-local prompts ahead of it (the main prompt and earlier steers) inside its prior boundary, so a failed identical steer restores its draft instead of settling silently.
- Queued-steer verdict watches stay dormant while the run stream is healthy and activate at stream end, instead of fetching the session detail every 2.5 seconds for the rest of a long run; activation is scoped to the owning stream generation so a stale finalizer cannot wake a newer run's watches, the fallback attempt time is recorded before fetching so a failed fallback retries after the widened interval instead of every tick, stopping a streamless reloaded session delivers its snapshot to deferred watches and activates its stopped generations instead of leaving them for the fallback (including when ownership moved during the stop fetch, via generation-scoped delivery, and when the post-stop detail fetch fails, via activation on abort confirmation and in the catch), a queued ack landing after its finalizer starts active instead of dormant against an ended generation marker, a post-stop snapshot still reporting running restarts polling so the eventual terminal transcript replaces the partial one instead of freezing on screen, and a widened fallback interval bounds any missed activation.
- A definitively refused fresh send (non-2xx before any stream) keeps its error and reason through resync and polling instead of being rewritten to completed or rejoining a still-unwinding older run as a pending prompt; only lost-stream errors rejoin, and an ambiguous pre-response transport failure now also keeps its error until a terminal resync proves persistence, clearing it only on proven persistence.

## [0.1.7] - 2026-12-14

### Fixed

- Login redirects honor only same-origin relative `next` paths (single leading slash, no backslashes or controls); external, protocol-relative, and `javascript:` targets fall back to home on both the gate-off bounce and token submit.
- Draft restoration after a failed send now checks whether the server persisted the message via the post-error transcript count: persisted messages are not restored as duplicates, and text typed while a failure settles is preserved with the failed text appended below it.
- The composer bottom row wraps and compresses its selectors at narrow widths so Send, Steer, and Stop stay reachable at 390px instead of being pushed offscreen.
- The providers modal focus trap now captures Shift+Tab from the initial panel focus instead of escaping to the backdrop and page behind it.
- The rewind menu clamps against the chat column edge instead of the viewport, and gained keyboard navigation: ArrowDown on the trigger opens to the first item, arrow keys move within the menu, and Escape or selection returns focus to the trigger.
- RunPanel stays mounted across right-panel tab switches, so unsaved settings edits are no longer silently discarded by flipping to Files or Todos and back.
- A failed session switch keeps the previously loaded session selected (sidebar highlight, draft scope, header, and transcript stay consistent) instead of pointing at the failed target, and the load-failure subtitle reads "Failed to load session" instead of "No session selected".
- Mobile drawers move focus into the drawer on open and restore it to the opener on close, and the sessions drawer gained a close button.
- Minor accessibility: the in-transcript run error is now an alert, and the scroll-to-latest and credential disconnect icon buttons carry accessible labels.
- Login next targets are validated without a second decode, so legitimate targets holding literal percent signs or encoded delimiters survive intact, and the login page itself (including its trailing-slash form) is rejected as a target.
- Repeated send failures restore the draft on every attempt via a monotonic error attempt counter, steering no longer clobbers the main prompt's restore record or the run-started persistence proof, and a failed session creation during send enters the same error state so its draft restores too.
- The rewind trigger and menu stay visible during keyboard use, ArrowDown works whether the menu was opened by click or keyboard, and async rewind completion no longer steals focus the user moved while the request was in flight.
- Mobile drawers are modal dialogs with trapped Tab order and distinct close labels, the desktop close-panel button only renders where the mobile drawer exists, RunPanel scrolls inside its container at all widths, a failed session switch no longer remounts the workspace panel for the failed target, and session creation in flight blocks switches instead of racing the click target.
- Mobile drawers no longer steal focus on AppShell rerenders during a run: the close callback is held in a ref so the focus effect runs only when a drawer opens or closes.
- The running composer row actually wraps at narrow widths (a missing space in the conditional wrap class, confirmed in the live DOM, is fixed), keeping Steer and Stop reachable at 390px.
- Draft restoration no longer depends on the post-error resync changing the transcript count: the run stream now reports whether the failed message persisted (settled count, or stream-started when the resync itself fails), failed resyncs still restore the draft, and attached images ride along when failed text is appended under a newer draft.
- Rewind selection returns focus to the chat scroll region when the rewind unmounts its own menu trigger, and login redirects reject the login page itself as a next target so a crafted link cannot bounce in a loop.
- Sends submitted while a session creation is in flight are rejected with a visible error and the draft restored, instead of starting a run on the old session that creation then resets underfoot; repeated failures restore on every attempt via a monotonic error counter that survives run resets and increments on fatal stream errors.
- Restored images merge with attachments made while a failed send settles instead of replacing them, and image attachment now caps selections to the remaining slots before reading any files.
- Session creation owns its in-flight lock at every entry point, sends submitted during creation are rejected with the draft restored, and persistence verdicts are sequence-checked so a slow resync from an earlier send cannot overwrite a newer send's verdict.
- Image attachment validates candidates in batches until the remaining slots fill with valid images, so unsupported files no longer consume slots a later valid file needed.
- The rewind menu activates into its first item from the keyboard, stays visible while focus is inside it, and returns focus only when the user has not moved it during the request; mobile drawers trap Tab among visible controls only.
- Every error transition now increments the restoration attempt counter, so drafts restore on resync-driven, polling-driven, and repeated failures alike; polling judges persistence by the settled transcript position of the prompt instead of its text appearing anywhere in history.
- RunPanel edits survive hiding the side panel and closing the mobile right drawer (editor state now lives above those mount boundaries), the panel scrolls inside its container at short viewports, and its stats rollup is memoized and lazy-mounted on first open.
- Login next targets are normalized through URL resolution before validation, closing dot-segment loops back to the login page while legitimate encoded targets survive.
- RunPanel async saves and reloads are session-guarded: switching sessions mid-request can no longer apply the old session's values or refresh over the new session, save errors and saving state reset on switch, and switching with dirty settings now asks before discarding them.
- Failed-send draft restoration is scoped to the session the send ran on, polling judges persistence against the pending prompt rather than later steering text, and resync results are generation-guarded so stale responses cannot overwrite a newer session or run.
- A steering message whose POST fails is restored into the composer instead of being lost, image attachments are scoped per session like drafts, and image budget checks run against the latest attachments rather than a stale snapshot.
- The right panel renders in one place only (desktop aside or mobile drawer) and hidden panels no longer fetch the workspace tree; RunPanel Save also disables during an optimistic run, before the session detail catches up.
- A failed session load suppresses the empty-state hero, Retry targets the session that actually failed, deleting a session clears stale load errors, rewind focus listeners clean up on sync throws and unmount, and provider disconnect buttons carry the provider's name.
- Regression coverage now guards cross-session restore leaks, stale resync failures, hidden-panel workspace fetches, duplicate right-panel mounts, stale load banners after delete, and Save during optimistic runs; each new test was verified to fail with its guard removed.
- Session switches re-confirm edits made while the target session loads before committing, submits during a pending switch are rejected with the draft restored, late resyncs from earlier runs cannot overwrite newer runs, steering failures no longer invalidate the main prompt verdict or strand its restoration on a failed resync, image reads started in one session cannot land in another, and drawer backdrops dismiss by pointer without standing in the tab order.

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
