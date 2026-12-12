<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

# Harness agent rules

## Stack and commands

- Package manager is Bun. The version in `packageManager` in `package.json` is canonical for installs and CI; run `bun run doctor` before diagnosing environment problems.
- Install with `bun install --frozen-lockfile` after dependency changes.
- `bun run verify` runs the architecture guard, typecheck, lint, format check, and unit tests with coverage.
- `bun run build` must pass for any app, lib, or component change that can affect the production bundle.
- `bun run e2e` must pass for user-visible behavior changes.
- Default dev and start commands bind loopback only. Network serving goes through `scripts/serve-network.mjs` and requires `FORGE_ACCESS_TOKEN`.

## Architecture

- `app/` contains pages and route handlers. Keep handlers thin: parse and validate input, call `lib/`, serialize the result. Business logic does not belong in route files.
- `lib/` is the domain layer. `components/` is presentation and client state only.
- `lib/db/store.ts` is a facade. SQL lives in `lib/db/repositories/`, one repository per table family. Schema and migrations live in `lib/db/schema.ts`; backups before migration are automatic.
- Provider catalog data lives in `lib/providers/presets.ts`. `registry.ts` owns lookup and environment base URL overrides. Adding a provider means adding preset data, not scattering kind checks through the codebase.
- LLM protocol adapters live in `lib/agent/llm/`. `llm-factory.ts` resolves credentials first, then selects the adapter. Endpoint quirks belong in the adapter subclass, not in callers.
- Agent execution flows through `session-runner`, the loop, and `tool-execution`. Do not add parallel execution paths.
- Tools are defined through the registry in `lib/tools/` with name, label, description, risk, and parameters. Output redaction happens once at the tool execution choke point in `lib/security/redact.ts`.
- Workspace file access goes through the containment helpers in `lib/workspace.ts`. Never hand-join a user supplied path and skip resolution.

## Dependency direction and file size

- `lib/` must never import from `components/`. The architecture guard enforces this.
- Components may import client-safe modules, types, and hooks from `lib/`. Never import Node-only database, filesystem, or credential modules into components.
- File budgets are enforced by `scripts/check-architecture.mjs`: `app/` routes and pages at most 300 lines, `lib/` and `components/` at most 450 lines, tests and e2e at most 800 lines.
- When a file approaches its budget, split by responsibility using the existing patterns: repositories under `lib/db/repositories/`, hooks and reducers beside the component, protocol adapters under `lib/agent/llm/`. Do not raise a budget to land a feature.
- `index.ts` barrels re-export only. No logic in barrels.

## Providers and credentials

- Credential resolution order is stored credential, then environment variable, then an actionable unauthenticated result. Provider keys come only from the store or documented environment variables.
- Never read provider credentials from implicit platform config files, home directory files, or other machine-local state.
- Secrets are encrypted at rest through `lib/providers/crypto.ts`. Rotating `FORGE_SECRET_KEY` means running `bun run credentials:rotate`; newer-format rows cannot be decrypted after the secret is removed or changed.
- Health and doctor output reports booleans and counts only. Never print token, secret, or key values.

## Security boundaries

- Every persisted or displayed tool result passes through the redactor before it reaches the store, the transcript, or the model.
- Explicit `read_file` output is exempt only for ordinary files. Credential-shaped files lose the exemption through `isCredentialPath`.
- Secret collection is dynamic from the preset catalog plus store and operator env values, refreshed during a run. Do not add a second hardcoded secret list.
- Bash execution goes through the blocklist, read-only classifier, permission rules, and sandbox policy. Do not spawn shells through new ad hoc paths.
- Network fetches validate the URL, resolve the host, refuse private addresses, re-check redirects, and cap response size and time.
- The access gate lives in `proxy.ts`. With no token configured only loopback hosts pass. Network mode without a token must refuse to start.

## Comment rules

The codebase uses comments to explain why code must stay the way it is. Follow that convention.

- Comment intent, invariants, ordering constraints, security rationale, race conditions, protocol quirks, and measured tradeoffs.
- Keep most comments to one to three lines placed beside the code they constrain. Longer blocks are for genuinely non-obvious decisions, such as why a regex quantifier is capped for performance or why a timeout must be set before a WAL pragma.
- Module docblocks describe a module's role and contract. Function docblocks explain non-obvious behavior, preconditions, or side effects. Simple getters and one-line delegations need no comment.
- Do not narrate what the code does, restate names or types, or write step-by-step explanations a reader can derive from the next line.
- Do not leave commented-out code, changelog prose, or conversation history in comments. Describe the present invariant, not who found the bug or which round fixed it.
- Do not add TODO, FIXME, or HACK placeholders. Either implement the work, track it in docs, or report it. The existing tree is effectively marker-free; keep it that way.
- Update or delete a comment in the same change that makes it stale. A stale comment is a bug.
- Prefer a clearer name, a small function, or a type over a long explanatory comment. If the rationale is longer than the code it explains, consider whether the design is wrong or the explanation belongs in `docs/`.
- In tests, comment only fixture intent and timing or race setup. Do not narrate assertions.

## Tests

- Unit tests mirror the lib layout under `tests/`. New lib behavior needs tests before it is called done.
- User-visible flows need e2e coverage in `e2e/`. Region screenshots in the visual spec are deliberate; full-page shots can mask content with Playwright's magenta default.
- Visual baselines are renderer-sensitive. Regenerate them only on the canonical machine with `bunx playwright test e2e/visual.spec.ts --update-snapshots`, then inspect whether the diff is layout or font rendering before accepting it.
- Stream and timer fakes must tolerate abort and close. Never enqueue from a raw timer without guarding the closed-controller case.
- Run targeted tests while iterating, then the full verify, build, and e2e gates before reporting completion.

## Docs, config, and scripts

- Behavior, provider, tool, or configuration changes update `README.md` and the relevant file in `docs/` in the same change.
- Every new environment variable goes into `.env.example` and the environment table in `docs/development.md`.
- Durable operational scripts live in `scripts/`. Repo-local diagnostics go in `scripts/diagnostics/`. Demo helpers go in `scripts/demo/`. Credential operations go in `scripts/credentials/`.
- Generated output is not source: `artifacts/`, `test-results/`, `coverage/`, `.next/`, `.tmp-e2e-*`, `.tmp-truth-*`, `tsconfig.tsbuildinfo`, `data/`, and `workspaces/` stay out of committed changes and cleanup targets.
- Add dependencies only when the standard library and existing dependencies cannot do the job. Update `bun.lock` in the same change.
- Do not edit the generated Next.js blocks at the top of this file.
