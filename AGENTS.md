# Harness agent rules

This project pins Next.js 16.5.1 in `package.json`. Some Next.js conventions changed in version 16. This repo uses `proxy.ts` for the request gate instead of a middleware file. Before using a framework API or convention that may have changed, read the matching guide in `node_modules/next/dist/docs/`. The generated Next.js agent blocks are disabled in `next.config.mts`. This file is human maintained.

## Stack and commands

- Bun is the package manager. `packageManager` in `package.json` pins the Bun version for installs. Run `bun run doctor` before diagnosing environment problems.
- Install with `bun install --frozen-lockfile` after dependency changes.
- `bun run verify` runs the architecture guard, typecheck, lint, format check, and unit tests with coverage.
- `bun run check` is the golden gate: verify plus build. Run targeted tests while iterating, and do not call work done until `bun run check` passes (plus `bun run e2e` for user-visible changes).
- Vercel runs the same build in hybrid mode: storage defaults under the system temp directory, auto-only permission mode, and data lost on instance recycle. Detection and limits live in `lib/deploy-target.ts`; local behavior is unchanged when the predicate is false. See the deployment section in `docs/development.md`.
- `bun run build` must pass for any app, lib, or component change that can affect the production bundle.
- `bun run e2e` must pass for user-visible behavior changes.
- Default dev and start commands bind loopback only. Network serving goes through `scripts/serve-network.mjs` and requires `FORGE_ACCESS_TOKEN`.

## Working discipline

- Treat check, verify, review, and report requests as read-only unless the same request says fix, implement, or change code. A question is not an order.
- Do not edit without explicit go-ahead for the stated scope. Vague approval is not permission, and approval for one task does not carry to the next. Once approved, complete the task without re-asking about details already settled.
- Never assert an unstated requirement. Ask before acting when a requirement is ambiguous, missing, or a product decision. Do not present an assumption as a fact or as the user's requirement.
- Do not assume. Verify against current code and, where behavior is in question, with a probe or test. Check the assumptions that bite: that a file present is actually wired and loaded, that a cap, truncation, or pattern keeps the end that matters, that docs wording matches the code it describes, and that a failing test means broken code rather than a wrong expectation in the test itself.
- Do not use subagents or delegate repo work unless the user explicitly asks for it in the current request. This rule governs agents working on this repo. It does not change the harness product's own subagent tool.
- Do not message other threads or agents without explicit go-ahead in the current request.
- Grep and search results are leads, not proof. Open the cited code before making factual claims in code, docs, or commit messages. In reviews, list verified pre-existing findings separately and keep them report-only unless the current task includes fixes.
- Verify every finding in a fix list against current code before fixing it. Skip invalid findings with a reason. Ask before product decisions.
- Use invariant fixes for validated bug classes. When a verified review finding is an instance of a broader class (redaction or parser boundaries, state or evidence handoffs, queue and ordering races, runtime compatibility), add a deterministic seeded property, model, or invariant test on the shared helper or state machine in addition to the example regression. Keep fixed seeds, bounded iterations, and no new dependency. Skip this for a one-off local fix that a focused regression covers.
- Triage reviews before editing. Unverified findings are hypotheses to reproduce or refute against current code. Before commit, only validated security, data-loss, runtime-incompatibility, or broken-behavior findings block. Defer P3 style, test-only, or docs cleanup unless it is a one-line fix. After one fresh final review returns no verified blockers, stop unless the user asks for another pass or a new blocker appears.
- Read `LESSONS.md` before debugging a recurring failure or changing an area it covers, and check whether a past entry already names the guard. Forge loads it into runs automatically. Agents without that loader must open it explicitly.
- Make surgical changes. Do not add drive-by refactors, new dependencies when the existing stack suffices, or configuration changes that hide errors. Do not lower coverage thresholds, raise file budgets, widen ignores, loosen validators, or skip tests to make a gate pass. Any narrow exception needs a why comment and a test.
- Validate both directions at trust boundaries. Values constrained by the UI or a schema must be revalidated when they arrive from files, imports, command payloads, provider responses, or MCP results. Regression tests should include hostile input, not only values the controls emit.
- Own every server and browser session you start. Check the port first with a health or root request. Never start a duplicate server on an occupied port. Stop only the process you started and verify the port is free. Leave a user-started server running. Close browser sessions you open. Never kill processes with broad patterns such as `pkill chrome` or `pkill next`.
- Clean up temp probes, mutation copies, and scratch files you create, leave ports 3000 and 3100 free when they are not occupied by user-owned servers, leave user-owned servers running, and keep `PLAN.md` absent.
- In agent-written replies, docs, commit messages, and code comments, do not use em dashes. Use a period or comma instead. Use straight quotes, sentence-case headings, and plain words over AI vocabulary.

## Repo-local workflow skills

- Use `skills/team-workflow/SKILL.md` when the user explicitly asks for the team workflow, orchestrated review or verification, or implementer and reviewer roles.
- Use `skills/release-prep/SKILL.md` for explicit release, version bump, changelog, commit-message, or release-notes work.
- Reading the matching skill file is the only allowed action before user confirmation. Then stop and ask for confirmation before any command, other file read, edit, message, or delegation. Never auto-start the workflow or spawn agents without explicit permission.
- Follow each skill's approval gates and reporting contract. This file remains authoritative when rules overlap.

## Verification claims

- Inspection is not verification. Do not call a review, pass, or fix "verified", "complete", "clean", "safe to merge", or "high confidence" unless you list the commands actually run and their results. Reading files is static inspection and must be labeled as not executed.
- A review report states its scope, commands executed with exact outcomes (test counts or exit codes), verified findings with a reproduction or exact trace, unverified suspicions, and what was not run. Without executed checks, attach no merge verdict.
- State what each executed result does and does not prove.
- An interrupted or unfinished pass is incomplete, not zero findings. Do not combine a partial pass into a clean result.
- Do not relay another agent's review verdict unless its transcript shows the executed commands and results. Without that evidence, report it as static inspection only.
- Passing gates or another agent's test results are not independent verification. Verify fixes yourself with diff review, probes, and mutation checks.
- Security, parser, state-machine, race, and boundary reviews require executed targeted tests plus at least one concrete probe or invariant test. Reading call sites alone is not verification.
- A fix is not verified until its regression test fails without the fix or a documented probe proves the guarded behavior; validated bug classes also need the seeded invariant test.
- Violating these rules invalidates the work and can end the assignment.

## Architecture

- `app/` contains pages and route handlers. Keep handlers thin. Parse and validate input, call `lib/`, and serialize the result. Business logic does not belong in route files.
- `lib/` is the domain layer. `components/` is presentation and client state only.
- `lib/db/store.ts` is a facade over repositories in `lib/db/repositories/`, one repository per table family. Schema and migrations live in `lib/db/schema.ts`. The store owns pragmas, pre-migration backups, and the OAuth flow sweeper. Credential payload rotation SQL lives in `lib/providers/rotation.ts`.
- Provider catalog data lives in `lib/providers/presets.ts`. `registry.ts` owns preset lookup and environment base URL overrides. Adding a provider normally means adding preset data. Put protocol differences in the matching adapter under `lib/agent/llm/` and adapter selection in `llm-factory.ts`. Do not scatter preset-id checks through routes, components, or tools.
- `llm-factory.ts` resolves credentials first and then selects the adapter. Endpoint quirks belong in the adapter, not in callers.
- Run orchestration is centralized in `lib/agent/session-runner.ts`. The agent loop calls `tool-execution.ts` for tool calls. Do not add parallel execution paths.
- Tools use the registry in `lib/tools/`. A tool definition has a name, label, description, risk, parameters, and execute function. It may also provide `evaluateRisk` for per-call risk refinement.
- Tool execution is the canonical redaction point. Setup commands, subagent results, and late background results bypass that path, so they must call the same redactor in `lib/security/redact.ts`.
- Workspace file access goes through the containment helpers in `lib/workspace.ts`. Never hand-join a user supplied path and skip resolution.

### Module map

- `lib/agent/session-runner.ts` owns run setup, steering queues, background result injection, and late-result redaction.
- `lib/agent/loop.ts` owns the turn loop. `tool-execution.ts` owns the canonical permission, execution, and redaction path for tool calls.
- `lib/agent/llm/` contains shared SSE and message helpers plus the OpenAI-compatible, Anthropic, and Z.AI adapters.
- `lib/providers/` contains the preset catalog, lookup, credential resolution, OAuth, encryption and rotation, preset validation, pricing, and adapter selection.
- `lib/tools/` contains the registry, file, search, interactive, bash, and web tools, plus the bash classifier, blocklist, and sandbox policy.
- `lib/db/` contains schema and migrations, the store facade and lifecycle, row mappers and types, and repositories by table family.
- `lib/client/` and `components/` hold browser API helpers and presentation state. Server-only database, filesystem, and credential modules stay out of components.

## Dependency direction and file size

- `lib/` must never import from `components/`. The architecture guard enforces this.
- Components may import client-safe modules, types, and hooks from `lib/`. Never import Node-only database, filesystem, or credential modules into components.
- File budgets are enforced by `scripts/check-architecture.mjs`. Keep `app/` routes and pages at most 300 lines, `lib/` and `components/` at most 450 lines, and tests and e2e at most 800 lines.
- When a file approaches its budget, split by responsibility using existing patterns. Use repositories under `lib/db/repositories/`, hooks and reducers beside the component, and protocol adapters under `lib/agent/llm/`. Do not raise a budget to land a feature.
- `index.ts` barrels re-export only. Put no logic in barrels.

## Providers and credentials

- For API-key providers, resolution checks the stored credential first and the preset environment variables second. If neither exists and the preset requires auth, return an actionable reason instead of guessing.
- Stored OAuth tokens refresh once per provider when expired and refresh is configured. Concurrent runs share one in-flight refresh. A failed refresh falls through to the existing access token so the provider returns its own auth error.
- Provider keys come only from the store or documented environment variables. Never read provider credentials from implicit platform config files, home directory files, or other machine-local state.
- List every BYOK environment variable in the preset `envKeys`. The redactor collects exact secrets from those names, so an incomplete list leaves a leak path open.
- Secrets are encrypted at rest through `lib/providers/crypto.ts`. Rows sealed with `FORGE_SECRET_KEY` cannot be decrypted after that secret is removed or changed, and rotation cannot migrate legacy environment-key v1 rows. Rotate them while the old secret is available with `bun run credentials:rotate`, or re-enter the credentials. Before rotating away from a secret that sealed legacy env-key v1 rows, re-save those credentials while the old secret is set so they become v2 rows, then rotate (see `docs/providers.md`).
- Health and doctor output may report status, counts, versions, timestamps, and paths needed for diagnosis. They must never print token, secret, or key values.

## Security boundaries

- Tool results pass through the redactor before they reach the store, the transcript, or the model. Ordinary explicit `read_file` output is the exception. Credential-shaped files lose that exemption through `isCredentialPath`.
- The redactor masks configured secret values exactly and credential-shaped values by pattern. Bash output and persisted bash logs also receive unconditional shape redaction.
- Secret collection reads provider env keys from the preset catalog, operator env values, and stored credentials. Session runs refresh the collection during the run. Do not add a second hardcoded secret list.
- Bash execution goes through the blocklist, read-only classifier, permission rules, and sandbox policy when sandboxing is enabled. Do not spawn shells through new ad hoc paths.
- `fetch_url` validates the URL, resolves the host, refuses private addresses, re-checks redirects, and caps response size and time. `web_search` calls the configured Z.AI provider endpoint with the user's key and sends no key when none is configured.
- The access gate lives in `proxy.ts`. With no token configured, only loopback hosts pass. Network mode without a token must refuse to start.

## Comment rules

The codebase uses comments to explain why code must stay the way it is. Follow that convention.

- Comment intent, invariants, ordering constraints, security rationale, race conditions, protocol quirks, and measured tradeoffs. Good examples in this tree explain why `busy_timeout` precedes the WAL pragma, why a regex quantifier stays capped after a measured quadratic scan, and why provider token refresh is deduped.
- Keep most comments to one to three lines placed beside the code they constrain. Use a longer block only for a genuinely non-obvious decision.
- Module docblocks describe a module's role and contract. Function docblocks explain non-obvious behavior, preconditions, or side effects. Simple getters and one-line delegations need no comment.
- Do not narrate what the code does, restate names or types, or write step-by-step explanations a reader can derive from the next line.
- Do not leave commented-out code, changelog prose, or conversation history in comments. Describe the present invariant, not who found the bug or which round fixed it.
- Do not add TODO, FIXME, or HACK comments. Finish the work, record what remains in docs, or report it.
- Update or delete a comment in the same change that makes it stale. A stale comment is a bug.
- Prefer a clearer name, a small function, or a type over a long explanatory comment. If the rationale is longer than the code it explains, reconsider the design or move the rationale to `docs/`.
- In tests, comment only fixture intent and timing or race setup. Do not narrate assertions.

## Tests

- Place tests with the area they cover. Use `tests/agent/`, `tests/providers/`, `tests/tools/`, and `tests/client/` for those layers. Put API, config, database, proxy, doctor, security, and serve-network tests at the `tests/` root or in the existing flat test files that already cover them.
- New lib behavior needs tests before it is called done.
- Cross-handoff shapes need exhaustive checks. A new field on state, evidence, or API shapes that passes through multiple transitions needs a compile-time exhaustive fixture plus a runtime preservation check with distinct non-default values. Optional fields must not let a dropped handoff compare undefined to undefined.
- Runtime and engine claims need executable enforcement: one shared contract constant pinned by test to `engines.node`, a fail-fast guard at the consumer, doctor diagnostics, and a version/capability matrix test. Docs alone are not enforcement.
- Assert observable effects, not proxies. A test must fail when the guard or command is removed: check the written file, restored draft, parsed JSON, or matched identity, not only diagnostic event counts or words computed styles never emit.
- User-visible flows need e2e coverage in `e2e/`. Region screenshots in the visual spec are deliberate. Full-page shots can mask content with Playwright's magenta default.
- Visual baselines are renderer-sensitive. Regenerate them only on the machine that owns the committed baselines with `bunx playwright test e2e/visual.spec.ts --update-snapshots`. Inspect the diff before accepting it and separate layout changes from font rendering changes.
- Stream and timer fakes must tolerate abort and close. Never enqueue from a raw timer without guarding the closed-controller case.
- Run targeted tests while iterating. Run `bun run check` before reporting completion, plus `bun run e2e` for user-visible changes.
- Use package scripts for test gates. `bun run test` and `bun run test:coverage` load `vitest.config.mts`. Targeted runs should use `bunx vitest run <files>` so the same config applies. Do not use bare `bun test`, which ignores the Vitest config and its coverage scope.
- Long gates take minutes. Read the tail output and the test-count summary. A killed or partial run is not a pass, even when the visible tail looks green.
- After formatting docs, rerun `bun run check`. Prettier can reshape markdown tables, and docs-drift tests check the structural facts those tables carry.
- When a docs-drift test fails after adding or removing a module, provider, tool, command, or environment variable, update the owning docs. Do not weaken the drift test to hide the mismatch.

## Docs, config, and scripts

- Behavior, provider, tool, or configuration changes update `README.md` and the relevant file in `docs/` in the same change.
- Every new environment variable goes into `.env.example` and the environment table in `docs/development.md`.
- Durable operational entrypoints live at the `scripts/` root. Repo-local diagnostics go in `scripts/diagnostics/`. Demo helpers go in `scripts/demo/`. Credential operations go in `scripts/credentials/`. Shared script helpers go in `scripts/lib/`.
- Generated output is not source. Keep `artifacts/`, `test-results/`, `coverage/`, `.next/`, `.tmp-e2e-*`, `.tmp-truth-*`, and `*.tsbuildinfo` out of committed changes. Treat those paths as disposable cleanup targets.
- `data/` and `workspaces/` are persistent local state. Keep them out of committed changes, but require explicit approval before deleting their contents.
- Add dependencies only when the standard library and existing dependencies cannot do the job. Update `bun.lock` in the same change.
- Notable behavior, security, configuration, provider, and tool changes get a `CHANGELOG.md` entry in the same change. Add work to `## [Unreleased]` first. A release cut moves those entries under a new `## [x.y.z] - yyyy-mm-dd` heading and updates the `version` field in `package.json` in the same change. Do not edit released entries except to correct a factual error.
- Append a short entry to `LESSONS.md` when a fix reveals a recurring or non-obvious failure mode. Record the symptom, cause, guard, and proof test. Keep it factual and brief.
- Do not commit, push, tag, or release unless the user explicitly asks. When asked to commit, use Conventional Commits with a bullet body listing notable changes and the verification actually performed. Use an area scope for ordinary work and a version scope only for a release commit.
