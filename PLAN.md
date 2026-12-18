# Forge P0 correctness fixes implementation plan

**Created:** 2026-12-18

**Complexity:** High

**Effort:** L

---

## 1. Overview and assumptions

### Goal

Fix the confirmed P0 correctness defects in Forge v0.1.9, close the related failure-propagation and reporting gaps identified in plan review, and ship the work as v0.2.0:

1. Remove the injected `NODE_ENV=test` from Bash, setup, and MCP child environments. Keep the minimal allowlist environment and do not inherit host secrets. Also stop `collectGitInfo()` from passing the full host environment to its git metadata child process.
2. Make automatic compaction enforce the configured character-history budget after every transformation, reject over-budget history before the main model request, and never emit a success summary or compaction event when the result still exceeds the budget.
3. Propagate subagent failures through foreground and background paths so an aborted, errored, max-turn, or over-budget subagent never looks like a successful empty result.
4. Add explicit, required budget fields to manual `/compact` across every return path, use the same counting function and constant with clearly documented message-set differences, and make the UI warning, resync, refresh, and compaction-card behavior unambiguous.
5. Add regression tests and e2e coverage, update docs, changelog, and lessons, and pass the repository verification gates.

### Anti-Goals (Out of Scope)

- Do not add provider-aware token budgeting or model context-window enforcement. That is P1 follow-up work.
- Do not add image or multimodal token accounting. Do not count base64 image length against the text character budget.
- Do not expand `historyChars()` into a full serialized-request measurement covering tool definitions, roles, IDs, or all JSON overhead in this change.
- Do not modify or remove `CI=1` in this change. Leave it unchanged and record any separate decision about it outside this plan.
- Keep the internal bubblewrap availability probe's `NODE_ENV: 'test'` unchanged. Qualify documentation so it distinguishes internal probes from user command environments.
- Do not merge the automatic in-memory compaction path with manual raw-row compaction.
- Do not introduce project/thread architecture, repository attachment, worktrees, diff review UI, or provider changes.
- Do not add database schema migrations or change persisted message/compaction row formats.
- Do not leave a separate `Unreleased` changelog state or publish from an inconsistent version. Atomically update `package.json` to `0.2.0` and create `CHANGELOG.md` `## [0.2.0] - 2026-12-18` in the final Phase 5 change; do not tag or publish a release unless explicitly requested.

### Assumptions and tradeoffs

- The P0 budget is the existing `historyChars()` metric: message `content` plus tool-call `name` and `arguments` lengths. It is a character-history budget, not a complete request-size or token guarantee.
- `DEFAULT_MAX_HISTORY_CHARS = 160_000` should live in one place in `lib/agent/compaction.ts` and be shared by `compactHistory()`, the automatic loop fallback, and manual `/compact`. Automatic and manual compaction use the same counting function and constant but measure different message sets: automatic compaction includes the live system prompt at index 0, while manual compaction measures persisted conversation rows through `historyFromMessages()`, which omits system-role rows and does not know the next run's generated system prompt. Document that a manually compacted history under budget does not guarantee the next run fits once the system prompt is prepended. Today `maxHistoryChars` is only an internal `RunDeps` test seam forwarded to subagents, not a `forge.json` or environment setting.
- Automatic compaction preserves user intent for retained content: retained user messages and retained tool-call arguments stay byte-for-byte unchanged, and retained assistant tool-call IDs and matching tool-result messages remain valid and paired. Older dropped messages are intentionally summarized; never truncate retained user messages, rewrite retained tool-call argument JSON, remove retained tool-call identifiers, or break assistant tool-call and tool-result pairing.
- If protected content, user messages, tool-call arguments, or the system prompt still keep the history over budget after safe trimming, automatic compaction returns `over-budget` and the loop stops before calling the main provider with an actionable error. This is preferred over silently rewriting user intent.
- Preflight lower bound is defined by the same candidate structure and trimming behavior as the final result: build the skeleton `[system, minimum valid summary wrapper, ...keptTail]`, render the wrapper with the smallest valid summary content (the empty-summary template), and apply the same safe in-place trimming helper that the final candidate uses, including its newest-two protection and index-1 start rules. The wrapper is only a lower-bound floor, not an assumed final summary size. If the unavoidable skeleton already exceeds `maxChars`, return `over-budget` without spending a summarizer call. The fallback note is larger than the minimum wrapper and is handled by the final check.
- Summarizer output is never trusted to fit. The existing 8,000-character summary cap does not guarantee final budget compliance. The final candidate is checked after all trimming and summary insertion; if it does not fit, return `over-budget`, never send it to the main model, and do not silently retry summarization indefinitely.
- Define the over-budget result invariant: `charsAfter === historyChars(messages)`, where `messages` is the best trimmed candidate produced by the attempt. The loop ignores `messages` on `over-budget`. `summary` is `null` on `over-budget`. `reason` strings must be content-free by construction and distinguish preflight rejection from post-summary rejection.
- Preserve the system-slot invariant explicitly: the loop guarantees `messages[0]` is the system message before calling `compactHistory()` through `run-setup.ts`; direct callers must pass the same shape. The first message is preserved verbatim whatever its role. Empty history with `force` stays `unchanged`.
- Validate `maxChars` as a finite, non-negative integer and `keepRecent` as a positive integer in `compactHistory()`; throw `RangeError` for invalid values. The loop hardcodes 12 and defaults the budget to `DEFAULT_MAX_HISTORY_CHARS`, so malformed values are only a direct-caller concern, and invalid-input tests should cover both boundaries.
- `unchanged` returns the input messages array by reference, preserving existing identity expectations. `force` has no production caller and is documented as a test seam that bypasses only the initial under-budget check, never the final budget check.
- Recurring per-turn compaction cost is pre-existing: after a successful compaction landing at budget, injected steering or background results can re-trigger summarization on a later turn. Acknowledge it in the plan or a lesson; adding hysteresis is not part of P0.
- Manual `/compact` should preserve its useful behavior of reducing a large history. Add required `maxChars: number`, `charsAfter: number | null`, and `overBudget: boolean | null` to `SessionCompactResult` and `CompactResponse`. `ok: true` means the compaction operation completed or applied, not that the resulting history satisfies the budget. `overBudget: true` is the authoritative warning state. `reason` stays `'compacted'` for over-budget successes so `overBudget` is the only warning signal. Use `null` for `charsAfter` and `overBudget` where no persisted history is available (initial running and missing-session early returns, or a vanished transaction-refusal session); compute a number and boolean for nothing-to-drop, error with current history, transaction-refusal with a refreshed session, and success. Hard error messages (`error` and `missing-session`) take precedence in the UI over budget warnings, while a transaction refusal with a refreshed session (including `running`) appends the refusal warning when `overBudget` is true; early `running` has no persisted count and no warning.
- Manual compaction persists the summarized replacement before reporting, so `ok && overBudget` still changed persisted history and must resync and refresh the workspace. Refusal paths recompute `charsAfter` from the refreshed session when one exists instead of reusing pre-summarization `charsBefore`, and return `null` when no session history is available.
- Subagent failure propagation is part of P0 integration. A subagent runs the same loop, so the new over-budget throw can fire there. The runner wrapper must not return `finalText` as a successful result when `status !== 'completed'`. Every non-completed `RunResult.status` must produce a non-successful subagent result with a generic status-specific content-free message for `error`, `aborted`, or `max_turns`. Also catch any rejection from `runAgentLoop` before a `RunResult` exists (its pre-try setup can throw) and convert it to a generic content-free failure so raw exception text cannot reach foreground tool results or the background queue. Do not forward the loop's `error` event message into subagent results: `runAgentLoop` emits raw `error.message` without content-free or redaction guarantees, so provider or tool error text could expose user content or credentials. Propagate that generic failure through foreground tool execution and background queue delivery; only a completed subagent with empty text may produce the benign "finished without returning a summary" tool result. Late-delivery cancellation notes remain cancelled/partial; a background task that settles quickly on abort before the cancellation path may deliver its own `[Background subagent failed]` message and tests should accept that explicit fast-settle behavior.
- Use a small neutral module for child environment construction (`lib/child-environment.ts`) so `bash-run.ts`, `mcp.ts`, and `prompts.ts` can import the same minimal allowlist without introducing a `tools`/`agent` dependency cycle. Handle missing or empty `PATH` and `HOME` with explicit safe fallbacks rather than non-null assertions.
- Existing tests that use tiny artificial budgets such as `maxHistoryChars: 400` or `maxHistoryChars: 1` were relying on the old unchecked send. Inventory every `maxHistoryChars` and `maxChars` test site first and make a deliberate retune-or-assert-rejection decision per site; preserve the small-model routing test's intent rather than deleting it. Regression tests must prove successful compaction still works with a realistic budget, not only that oversized histories are rejected.
- Keep the environment change surgical: remove `NODE_ENV: 'test'` from `buildEnvironment()`, keep the fixed allowlist and explicit MCP override precedence, extend the same minimal allowlist to `collectGitInfo()`, and do not inherit arbitrary host environment variables in any child process.

### Success Criteria

- [ ] A real Bash child process sees `NODE_ENV` unset by default, and an inline `NODE_ENV=production` command still works.
- [ ] A real MCP child process sees `NODE_ENV` unset by default, and an explicit per-server `NODE_ENV` override is delivered.
- [ ] `collectGitInfo()` still collects branch, status, and commits while its git child does not receive an arbitrary host secret environment variable.
- [ ] A shared neutral child-environment helper supplies safe fallbacks when `PATH` or `HOME` is missing or empty and is used by Bash, MCP, and git metadata children without dependency cycles. Direct helper tests assert arbitrary source secrets such as `SECRET_TOKEN` are excluded and only allowlisted keys are returned. `collectGitInfo()` exposes a testable source-env seam and its git-secret regression test observes the real child environment through a fake `git` executable.
- [ ] Documentation states that Forge does not inject `NODE_ENV` into agent shell, setup, MCP, or git metadata child commands, and distinguishes the internal bubblewrap availability probe from user command environments. No unverified claims about project `.env` loading are added.
- [ ] Automatic compaction returns a discriminated result with status and sizes; every successful result satisfies `historyChars(messages) <= maxChars`.
- [ ] The six reproduced over-budget cases no longer return an unchecked history or a misleading success summary.
- [ ] A preflight case using the exact candidate skeleton and same trimming helper returns `over-budget` without calling the summarizer, including a boundary test for the `contextSummaryContent('')` wrapper definition.
- [ ] A summarizer response that still leaves the final candidate over budget returns `over-budget` with `reason: 'post-summary-over-budget'`, `summary: null`, satisfies `charsAfter === historyChars(messages)`, is not retried in a loop, and never reaches the main agent inference call.
- [ ] The three over-budget reasons are closed and tested per path: `preflight-over-budget` returns the trimmed skeleton, `post-summary-over-budget` returns the trimmed final candidate, and `trim-over-budget` returns the trimmed original messages; all carry matching `droppedMessages` and `trimmedMessages` counts.
- [ ] A multi-turn loop test asserts a turn-2 over-budget rejection does not modify or stamp an error onto turn 1's assistant message meta.
- [ ] An over-budget automatic result never reaches the main agent inference call; tests distinguish summarizer requests from main requests by omitting the default stub summarizer seam or tracking it explicitly.
- [ ] Successful compaction with a realistic budget still works and returns `compacted` or `trimmed` with a truthful summary and `charsAfter === historyChars(messages)`.
- [ ] `unchanged` preserves the input messages array reference. `force` never bypasses the final budget check.
- [ ] `compactHistory()` validates `maxChars` as a finite, non-negative integer and `keepRecent` as a positive integer, throwing `RangeError` for invalid inputs.
- [ ] Tests assert retained user messages and retained tool-call arguments remain byte-for-byte unchanged, dropped older messages are intentionally summarized, and retained tool-call/result relationships and identifiers remain valid after compaction.
- [ ] Every existing artificial-budget test site is inventoried and updated deliberately, preserving small-model summarizer routing coverage.
- [ ] Subagent over-budget or other non-completed loop failures, and rejections before `runAgentLoop` returns a status, produce a foreground tool error and a background failed result with generic status-specific content-free wording instead of a benign empty success. Neither an error-event message containing sensitive text nor a raw rejection exception message is ever exposed. Completed empty subagents retain the benign summary behavior. Late-delivery cancellation notes remain cancelled/partial, while fast-settling aborted background tasks may deliver their own failed-result message; both behaviors are explicitly tested.
- [ ] Manual `/compact` has required `maxChars`, `charsAfter` (nullable only when no history is available), and `overBudget` fields on every return path with the documented per-reason behavior, including refreshed stale-refusal counts.
- [ ] `ok && overBudget` still resyncs and refreshes the workspace, shows the pinned warning text instead of the normal success toast, and `error`/`missing-session` failures take precedence over budget warnings. Early `running` uses a no-compaction message that does not imply summarization began and has no warning, while transaction-refusal `running` with refreshed counts appends the refusal warning when `overBudget` is true. Refusal paths have pinned messaging.
- [ ] The compaction UI does not add a card for an over-budget turn; a card from an earlier successful compaction in the same run may remain visible above the error and is tested explicitly.
- [ ] E2E coverage exercises deterministic automatic over-budget rejection and deterministic manual `/compact` warning/refusal plus resync behavior without depending on real model output or accidental prompt size.
- [ ] Existing and new tests pass under the repository coverage and file-size gates; `bun run check`, `bun run e2e`, and `git diff --check` pass.
- [ ] `README.md`, `docs/architecture.md`, `docs/permissions.md`, `CHANGELOG.md`, and `LESSONS.md` accurately describe the new behavior.

---

## 2. Technical approach

### Architecture Decision

#### Environment

- Remove `NODE_ENV: 'test'` from `buildEnvironment()` in `lib/tools/bash-run.ts`.
- Extract the fixed allowlist into a small neutral module `lib/child-environment.ts` exporting a builder that accepts an optional source environment (default `process.env`). Add a server-only-by-convention docblock because it imports `node:os`. Both `lib/tools/bash-run.ts`, `lib/tools/mcp.ts`, and `lib/agent/prompts.ts` import it without a `tools`/`agent` cycle. Keep `buildEnvironment` re-exported from `bash-run.ts`/`bash.ts` if existing callers depend on it.
- Preserve the fixed environment allowlist (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `TERM`, `CI`, `FORCE_COLOR`, `SHELL`, `USER`). Do not spread `process.env`. Keep existing fixed values for `LANG`, `LC_ALL`, `TERM`, `CI`, `FORCE_COLOR`, `SHELL`, and `USER`; take only `PATH`, `HOME`, and `TMPDIR` from the source environment, treating missing or empty values as absent with explicit safe fallbacks: `PATH: source.PATH || '/usr/local/bin:/usr/bin:/bin'`, `HOME: source.HOME || os.homedir()`, and `TMPDIR: source.TMPDIR || '/tmp'`, rather than non-null assertions. `CI` remains `'1'` regardless of any source `CI` value. When testing a source environment without `HOME`, assert the fallback equals `os.homedir()` so the expectation is pinned. Document that the `/usr/local/bin:/usr/bin:/bin` fallback assumes a POSIX environment, consistent with Forge's existing child environment defaults (`SHELL: '/bin/bash'`, `TMPDIR: '/tmp'`).
- Leave the existing `mcp.ts` spread order conceptually unchanged (`{ ...buildEnvironment(), ...env }`) so explicit MCP server environment overrides continue to work.
- Leave the `NODE_ENV: 'test'` in `lib/tools/sandbox.ts` unchanged because it only configures the `bwrap` availability probe running `/bin/true`. Document this as an internal probe, not an agent command environment.
- In `lib/agent/prompts.ts`, replace `collectGitInfo()`'s `{ ...process.env, GIT_TERMINAL_PROMPT: '0' }` with the shared minimal environment plus `GIT_TERMINAL_PROMPT: '0'` so git never prompts. Add an optional source-environment parameter `collectGitInfo(workspace, sourceEnv = process.env)` mirroring the shared helper so a deterministic test can inject a secret and a PATH-shim fake `git` executable that records its received environment. Assert the arbitrary host secret is absent, `GIT_TERMINAL_PROMPT` is `0`, and branch/status/commit parsing still works through existing real-git tests.
- Git metadata uses standard cwd-based in-tree repository/worktree discovery. Do not forward host `GIT_DIR`, `GIT_WORK_TREE`, or `XDG_CONFIG_HOME`; document that environment-configured external git directories are not supported by this minimal environment, avoiding cross-workspace git reads.
- Add a short comment beside the environment builder explaining that child commands receive a minimal environment and no injected `NODE_ENV`, so a future refactor does not reintroduce the defect.

#### Compaction result contract

Centralize the budget and expose a discriminated result so callers cannot accidentally treat over-budget history as successful compaction:

```ts
export const DEFAULT_MAX_HISTORY_CHARS = 160_000;

export type CompactionOverBudgetReason =
  'preflight-over-budget' | 'post-summary-over-budget' | 'trim-over-budget';

export type CompactionResult =
  | {
      status: 'unchanged';
      messages: AgentMessage[];
      summary: null;
      droppedMessages: 0;
      trimmedMessages: 0;
      charsBefore: number;
      charsAfter: number;
    }
  | {
      status: 'compacted' | 'trimmed';
      messages: AgentMessage[];
      summary: string;
      droppedMessages: number;
      trimmedMessages: number;
      charsBefore: number;
      charsAfter: number;
    }
  | {
      status: 'over-budget';
      messages: AgentMessage[];
      summary: null;
      droppedMessages: number;
      trimmedMessages: number;
      charsBefore: number;
      charsAfter: number;
      reason: CompactionOverBudgetReason;
    };
```

- Keep the shape simple; exact field names may be adjusted to match existing style, but status, before/after sizes, closed failure reason, counts, and the rule that only successful statuses carry a summary are required.
- `messages[0]` is the system slot by contract. The loop guarantees it through `run-setup.ts` before every call; direct callers must do the same. Preserve the first message verbatim whatever its role; empty history with `force` returns `unchanged`.
- `unchanged` explicitly returns the original input array reference on every unchanged branch, never a copy from the trim helper. It has `summary: null`, `droppedMessages: 0`, `trimmedMessages: 0`, and equal before/after counts.
- `compacted` and `trimmed` always satisfy `charsAfter <= maxChars` and `charsAfter === historyChars(messages)`.
- `over-budget` always has `summary: null`, a closed `reason`, and `charsAfter === historyChars(messages)`. Pin returned `messages` per path: `preflight-over-budget` returns the trimmed skeleton; `post-summary-over-budget` returns the trimmed final candidate; `trim-over-budget` (the `cut <= 1` path) returns the trimmed original messages. The loop ignores `messages` on this status.
- Define diagnostic counts consistently per returned candidate: `droppedMessages` is that candidate's omitted older-message count (`cut - 1` for the cut paths, 0 for trim), and `trimmedMessages` is the number of messages whose content was shortened in that same candidate. Report only the count for the candidate the result returns; never accumulate counts from the discarded preflight skeleton into a `post-summary-over-budget` or `compacted` result. `preflight-over-budget` reports the trimmed skeleton's count, `trim-over-budget` reports the trimmed original messages' count, and `reason` is content-free and closed to the three path labels above.
- Export a shared summary-wrapper helper, such as `contextSummaryContent(summary: string): string`, that renders the existing `<context-summary>` template. Both preflight and the final candidate use it; preflight renders it with the empty-summary template `contextSummaryContent('')`, and boundary tests import the same helper.
- `force` remains a test seam that bypasses only the initial under-budget check; it never bypasses the final check.
- Define `maxChars` as a finite, non-negative integer, defaulting to `DEFAULT_MAX_HISTORY_CHARS`; throw `RangeError` for `NaN`, infinities, fractions, negative values, or non-numbers at the function boundary. `maxChars: 0` is valid and makes any non-empty candidate over budget.
- Define `keepRecent` as a positive integer: validate at the function boundary and throw a `RangeError` for values below 1 or non-integers; add a contract test for the invalid value. The loop hardcodes 12.
- Do not return a success summary when `charsAfter > maxChars`.

#### Automatic compaction algorithm

In `lib/agent/compaction.ts`:

1. Validate `maxChars = options.maxChars ?? DEFAULT_MAX_HISTORY_CHARS` as a finite, non-negative integer and `keepRecent` as a positive integer, throwing `RangeError` otherwise, then compute `charsBefore = historyChars(messages)`.
2. If `!force && charsBefore <= maxChars`, return `unchanged` with the original messages reference, never a copied array.
3. Compute `cut = findCut(messages, keepRecent)`.
4. Use one shared safe-trimming helper for both preflight and final candidates that returns a copy plus a trimmed-message count. Only tool-result content over 2,000 chars and assistant text over 8,000 chars are truncated in place with clear markers; never touch the newest two messages, user messages, tool-call arguments, or identifiers. Preserve tool-call/result pairing because this path never removes messages.
5. When `cut <= 1`, run safe trimming on the current messages and check the final size:
   - If it fits and changed, return `trimmed` with a truthful summary that says the character budget was met and the trimmed count.
   - If it fits unchanged, return `unchanged` with the original array reference.
   - If it is still over, return `over-budget` with `reason: 'trim-over-budget'`, `messages` equal to the trimmed original messages, matching trimmed count, `charsAfter === historyChars(messages)`, no success summary, and `droppedMessages: 0`.
6. When `cut > 1`:
   - Build the preflight skeleton from the actual unavoidable messages: `[system, contextSummaryContent(''), ...keptTail]`. Apply the same safe-trimming helper to that skeleton, including its newest-two protection and index-1 start rule, so preflight and final logic cannot diverge. If the best-case skeleton is already over `maxChars`, return `over-budget` with `reason: 'preflight-over-budget'`, `messages` equal to the trimmed skeleton, matching counts, and `charsAfter === historyChars(messages)` immediately without calling the summarizer.
   - Otherwise summarize the dropped older messages as today, including the existing fallback note behavior on summarizer failure. Do not retry summarization in a loop when the candidate still cannot fit.
   - Build `[system, summaryMessage, ...keptTail]` with the shared `contextSummaryContent(summary)` helper. Do not trust summarizer output to fit, even though existing behavior caps it at 8,000 characters.
   - Run the same safe-trimming helper on that final candidate if it is over budget. This covers oversized recent tails and checks the final summary insertion as well. The final check after all trimming and summary insertion is authoritative.
   - If the final candidate satisfies `historyChars <= maxChars`, return `compacted` with the summary, dropped count, and trimmed count.
   - If it is still over, return `over-budget` with `reason: 'post-summary-over-budget'`, `summary: null`, `messages` equal to the trimmed final candidate, matching counts, and `charsAfter === historyChars(messages)`. Never send that candidate to the main model.
   - Add boundary tests for the `contextSummaryContent('')` wrapper definition and for preflight versus final candidate trimming on a tail whose first message is eligible only in the full skeleton.
7. Expose `droppedMessages` and `trimmedMessages` on every result variant so the loop error template can report counts consistently without optional fields.

#### Automatic loop handling

In `lib/agent/loop.ts`:

- Import the shared budget constant instead of repeating `160_000`.
- Reset `currentMessageId = null` at the start of each turn before `collectTurnInputs` and compaction, and only assign it after the assistant placeholder is created. Without this reset, a turn-2+ over-budget throw reaches the outer catch while `currentMessageId` still points to the previous turn's assistant row, incorrectly stamping the error into that completed message's meta.
- Check `compacted.status` before emitting a compaction event or calling the main model:
  - For `over-budget`, throw an actionable error before appending the assistant placeholder and before `llm.stream()`.
  - The final budget check is authoritative; the 8,000-character summary cap does not bypass it. Do not retry summarization inside the loop when the result is still over budget.
  - Pin a content-free error template using the closed reason taxonomy: `preflight-over-budget`, `post-summary-over-budget`, or `trim-over-budget`, together with the budget, resulting character count, dropped count, and trimmed count. Include safe guidance such as shortening the prompt or starting a new session. Never include message content, tool arguments, or secrets.
  - Keep `reason` content-free by construction and test the error shape for budgets, reason category, and counts only.
- Only assign the compacted history and emit the `compaction` event for successful statuses (`compacted` or `trimmed`). `unchanged` keeps the existing history.
- Add a multi-turn loop test where turn 1 completes and turn 2 rejects as over budget; assert the fatal error event is emitted and turn 1's assistant message content and meta remain untouched (no stamped error), while the run completes as `error`.
- Let the loop's existing outer catch emit the fatal error event, mark the run as `error`, and produce the terminal state. Do not add a parallel error path.
- Preserve the current compaction-card behavior in multi-turn runs: an over-budget turn adds no compaction event and no new card, while a card from an earlier successful compaction in the same run may remain visible above the fatal error. Test that exact behavior rather than asserting an absolute "never displays" guarantee.

#### Subagent failure propagation

A subagent runs the same loop, so the over-budget throw and other loop failures must not be converted into a successful-looking empty result.

- In `lib/agent/subagent.ts`, inspect `RunResult.status` after `runAgentLoop` returns. `runAgentLoop` emits raw `error.message` from its outer catch without a content-free or redaction guarantee, so do not capture or forward that event message into subagent results. `runAgentLoop` also has setup outside its internal try block (`collectGitInfo`, instruction loading, dynamic tool prompt indexing, and system prompt assembly), so a throw there can reject before any status exists; `BackgroundTaskQueue.start()` stores a rejection's raw `error.message` and foreground tool handling would also see it. Wrap the `runAgentLoop` await in try/catch and convert any rejection to a generic content-free failure (for example `Subagent failed.`) before it reaches foreground or background callers. Use an exhaustive status switch or lookup with explicit cases for `error`, `aborted`, and `max_turns`, plus a safe generic default for any unexpected or future status; only `'completed'` may return `finalText`. Every non-completed `RunResult.status` must throw an Error or return a structured failure; the preferred minimal approach is throwing an Error from the runner wrapper so existing error handling handles both foreground and background paths. Keep the event filter limited to approvals.
- Derive failure text only from the status category, using generic status-specific content-free wording for `error`, `aborted`, and `max_turns`, such as `Subagent failed.`, `Subagent was aborted.`, or `Subagent stopped after reaching its turn limit.` The default branch for any future or unexpected status uses a generic safe failure message rather than falling through to success. Do not include error-event text, rejection exception text, message content, tool arguments, or secrets; add regression tests that inject a sensitive error-event message and a pre-status runner rejection, and assert neither raw text appears in foreground or background results.
- Foreground path: `lib/agent/tool-execution.ts` catches the thrown error and records the `subagent` tool result with status `error` and a useful output. Update `lib/tools/interactive.ts` only so that the benign "The subagent finished without returning a summary." message applies strictly to a completed subagent with empty text.
- Background path: `BackgroundTaskQueue.start()` catches the rejected subagent promise as `ok: false`, and late delivery formats `[Background subagent failed]` with the generic status-specific error message. Verify the same propagation applies to background completion and over-budget failures. Cancellation labelling is scoped precisely: synthetic notes delivered by `deliverLateBackgroundResults` for tasks it cancels remain cancelled/partial with existing wording, while a background subagent that rejects quickly on abort before the grace/cancel path may be delivered as `[Background subagent failed]` with its own rejection message; tests should assert both behaviors explicitly.
- Audit existing tests for non-completed subagent expectations; add foreground and background over-budget failure tests, non-completed-status tests with and without a fatal error event, a sensitive-error-event non-leak test, fast-abort background failure coverage, and preserve the existing completed-empty-subagent and late-delivery cancellation behavior.

#### Manual `/compact` handling

- In `lib/agent/session-compact.ts`, import `DEFAULT_MAX_HISTORY_CHARS` and share `historyChars()` and the constant with automatic compaction. Explicitly document the different measured message sets: manual compaction measures persisted conversation rows; automatic compaction also includes the live system prompt.
- Add required `maxChars: number`, `charsAfter: number | null`, and `overBudget: boolean | null` to `SessionCompactResult` and `CompactResponse`. Change the existing `charsAfter` type from `number` to `number | null`; client arithmetic such as freed-character calculation runs only for successful results with a non-null number. `reason` stays `'compacted'` for over-budget successes; `overBudget` is the only warning signal. Compute the fields per return path as follows:

| Reason                                                                             | `ok`    | `overBudget`                      | `charsAfter`                              | `maxChars` | UI/resync behavior                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------- | ------- | --------------------------------- | ----------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `running` (early server result)                                                    | `false` | `null`                            | `null`                                    | default    | Client's prior `ctx.running` check shows "Stop the running agent before compacting."; if an early server `running` result (`charsAfter === null`) reaches this branch, show "A run is already active for this session; nothing was compacted." with no budget warning appended; no resync; no provider call. |
| `missing-session` (early)                                                          | `false` | `null`                            | `null`                                    | default    | Existing "session no longer exists" failure message wins; no resync.                                                                                                                                                                                                                                         |
| `nothing-to-drop` (cut <= 1)                                                       | `false` | `charsBefore > maxChars`          | `charsBefore` (current persisted history) | default    | Existing short-history message; append budget warning when `overBudget` is true.                                                                                                                                                                                                                             |
| `error` (credential/client factory)                                                | `false` | `charsBefore > maxChars`          | `charsBefore` (current history)           | default    | Existing error toast takes precedence; `overBudget` is diagnostic only and no budget warning is appended; no provider call.                                                                                                                                                                                  |
| transaction refusal with current session (`changed`, `running`, `nothing-to-drop`) | `false` | refreshed `charsAfter > maxChars` | refreshed persisted count                 | default    | Re-read current session and compute `charsAfter = historyChars(historyFromMessages(current.messages))`; do not reuse pre-summarization `charsBefore`. Existing reason message with budget warning when `overBudget` is true, including `reason: 'running'` with refreshed counts.                            |
| transaction refusal where session vanished                                         | `false` | `null`                            | `null`                                    | default    | `missing-session` message wins; no resync.                                                                                                                                                                                                                                                                   |
| success                                                                            | `true`  | persisted `charsAfter > maxChars` | persisted count                           | default    | If `overBudget` false show normal success toast; if true show warning toast; always resync and refresh workspace.                                                                                                                                                                                            |

- Compute initial `charsBefore` and `charsAfter` through the existing `historyFromMessages` path. Do not add a live system-prompt floor to manual compaction in P0; document that manual under-budget does not guarantee the next automatic run fits once the system prompt is prepended.
- Keep raw-row `cutIndex = Math.max(1, session.messages.length - KEEP_RECENT)` and `store.compactSession()` persistence behavior intact. Do not merge this path with automatic compaction.
- After computing `charsAfter` from the persisted/refreshed session, return required nullable `charsAfter`, `overBudget`, and `maxChars`. Return the new fields from the existing `/api/sessions/:id/compact` route automatically through its JSON response.
- UI behavior in `lib/client/slash-commands.ts`:
  - Pin canonical warning wording in tests. Success warning template: `Compacted, but history is still over the ${maxChars}-character budget (${charsAfter} chars in history).` Refusal warning appends: `History remains over the ${maxChars}-character budget (${charsAfter} chars in history).`
  - On `ok && overBudget`, show the warning instead of the normal success toast, still call `resync()` and `refreshWorkspace()`, because persisted history changed.
  - On `!ok`, show the reason-specific failure message first. `error` and `missing-session` take precedence and suppress any budget warning entirely. For `nothing-to-drop`, `changed`, and transaction-refusal `running` with `overBudget === true`, append the refusal budget warning; early `running` has `overBudget === null` and never appends one.
  - Use an explicit `overBudget === true` check, not truthiness, because `null` means unknown. Distinguish early server `running` (`charsAfter === null`) from transaction-refusal `running` (refreshed non-null counts): early refusal shows "A run is already active for this session; nothing was compacted." and the client's prior `ctx.running` check still shows "Stop the running agent before compacting."; transaction refusal keeps "A run claimed this session while summarizing; nothing was compacted." and appends the budget warning when over budget.
  - Keep the existing success toast only when `ok && overBudget === false`; ordinary success behavior includes resync and refresh.
- Preserve existing missing-session and running guards.

#### Documentation and test inventory requirements

- Update environment docs narrowly: Forge does not inject `NODE_ENV` into agent shell, setup, MCP, or git metadata child commands, and continues to use its fixed minimal child-process environment unless the command or MCP server configuration sets variables explicitly. Distinguish the internal bubblewrap availability probe if mentioned; do not claim Forge loads or does not load project `.env` files without verification.
- Update compaction docs to use "character-history budget", describe summarization, bounded in-place trimming, rejection, manual warning behavior, the automatic-versus-manual message-set difference, and the multi-turn compaction-card behavior. Remove or qualify the current "serialized history" wording that does not match `historyChars()`.
- Atomically update `package.json` `version` to `0.2.0` and add `## [0.2.0] - 2026-12-18` above the existing `## [0.1.9]` heading in `CHANGELOG.md`; do not create an `Unreleased` heading or leave the package version and changelog out of sync.
- Add `LESSONS.md` entries covering the child-environment injection failure mode, the unchecked compaction budget/false-summary failure mode, and the subagent failure-propagation hole, each with its proof tests. Include a note about the recurring per-turn compaction cost if useful.
- Existing artificial-budget test sites must be inventoried before editing:
  - `tests/agent/loop.test.ts` (`maxHistoryChars: 400` compaction-event test).
  - `tests/agent/loop-features.test.ts` (`maxHistoryChars: 1` small-model routing test; rewrite with a realistic budget while preserving small-model-first assertions).
  - `tests/agent/compaction.test.ts` (`maxChars: 60_000` kept-tail case and `maxChars: 1000` with an 8,000-char summary; retune or invert to explicit rejection expectations as appropriate).
  - Enumerate any other `maxHistoryChars`/`maxChars` sites with grep before changing tests; some 1,000-budget cases may still pass.

### Data Migration and State Strategy

- No schema changes and no migrations.
- No persisted message, snapshot, or summary format changes.
- Automatic compaction remains in-memory for a run; manual compaction continues to use existing raw-row replacement and persistence.
- New client/API fields are additive JSON fields, so existing stored sessions remain compatible.
- Subagent failures become existing tool-error results and existing `[Background subagent failed]` delivery; no new storage format is required.

### Security and Observability

#### Security

- Preserve the allowlist boundary for every child process: Bash, setup, MCP, and git metadata reads. Never copy arbitrary host environment variables into a child. Explicit MCP server env overrides remain intentional operator configuration.
- Keep automatic over-budget errors and subagent failure messages free of user message content, tool arguments, and secrets. Report only counts, budgets, status categories, and safe guidance.
- Existing same-origin and access controls on `/api/sessions/:id/compact` remain in place.
- No new filesystem paths, network access, dependencies, or authentication surfaces are added.

#### Observability

- Successful automatic compaction continues to emit the existing `compaction` event.
- Over-budget automatic rejection emits the existing fatal `error` event with a content-free actionable message and produces the existing `run_completed` error status.
- Subagent failures surface as existing tool errors in the foreground and `[Background subagent failed]` messages in the background, using generic status-specific content-free failure text without forwarding raw error-event or rejection exception messages.
- Manual `/compact` warnings and refusal messages are delivered through the existing slash-command toast mechanism.
- No new logging or metrics infrastructure is needed; tests assert the event, tool-result, message, and toast behavior.

### Integration Points

- `lib/tools/bash-run.ts`: shared environment used by agent Bash and setup phase.
- `lib/tools/mcp.ts`: MCP server child environment default; explicit server env override.
- `lib/agent/prompts.ts`: git metadata child environment.
- `lib/agent/compaction.ts`: automatic compaction, shared budget constant, result status, summarizer.
- `lib/agent/loop.ts`: calls automatic compaction and invokes the main provider stream.
- `lib/agent/subagent.ts`: subagent runner status/error propagation.
- `lib/tools/interactive.ts`: foreground subagent tool result handling.
- `lib/agent/background.ts`: background failure delivery.
- `lib/agent/session-compact.ts`: manual `/compact` persistence and result.
- `app/api/sessions/[id]/compact/route.ts`: returns manual compaction result; verify new fields flow through.
- `lib/client/slash-commands.ts`: client response type, warning text, resync/refresh behavior.
- `lib/client/run-events.ts` and `components/chat-view.tsx`: compaction-card multi-turn behavior verification.
- Tests under `tests/tools/`, `tests/agent/`, `tests/client/`, and `e2e/`.
- Documentation under `README.md`, `docs/`, `CHANGELOG.md`, and `LESSONS.md`.

---

## 3. Current state analysis

### Existing code and patterns

- The repository uses Bun for installs and scripts, Next.js 16.5.1, TypeScript strict mode, Vitest with coverage thresholds, and Playwright e2e.
- `AGENTS.md` requires targeted tests while iterating and the golden gate `bun run check` before calling work done, plus `bun run e2e` for user-visible changes. Tests for `lib/` behavior are required. File budgets are enforced by `scripts/check-architecture.mjs` (450 lines for lib/components, 800 for tests).
- `buildEnvironment()` in `lib/tools/bash-run.ts` currently returns a fixed minimal environment including `CI: '1'` and `NODE_ENV: 'test'`. `runBash()` passes it to every spawned Bash command, including setup commands via `lib/agent/setup-phase.ts`. `McpClient` spreads it before `env` overrides in `lib/tools/mcp.ts`. `collectGitInfo()` in `lib/agent/prompts.ts` currently spreads `process.env` into its git child, contradicting the minimal-environment boundary.
- The bubblewrap availability probe in `lib/tools/sandbox.ts` sets `NODE_ENV: 'test'` only for its internal `/bin/true` probe.
- `historyChars()` sums message content plus tool-call arguments and name. `compactHistory()` returns only `messages`, `summary`, and `droppedMessages`; `trim` only truncates tool/assistant content outside the newest two messages; the cut path does not recheck final size.
- `lib/agent/loop.ts` only checks `if (compacted.summary)` before replacing history and emitting the compaction event; it then calls `llm.stream()` for the main model.
- `createSummarizer()` calls `deps.llm.stream()` with `tools: []` and the summarizer system prompt. Tests using the default injected stub summarizer cannot observe a loop-created summarizer request.
- `lib/agent/session-compact.ts` is a separate path used by `/compact`. It keeps the newest 12 raw rows, summarizes older rows, persists the replacement, calculates `charsAfter`, and returns `ok: true` without a budget comparison. It has multiple return paths and stale refusals reuse pre-summarization counts. `historyFromMessages` skips system-role rows, so manual and automatic paths measure different message sets.
- `lib/agent/subagent.ts` returns `result.finalText` without checking `status` and filters emitted events to approvals; `lib/tools/interactive.ts` turns empty output into a benign success message. This is a pre-existing failure-propagation hole that the new automatic over-budget throw would trigger deterministically.
- `lib/client/slash-commands.ts` has a separate `CompactResponse` type and success toast; only the success branch resyncs and refreshes. `components/chat-view.tsx` renders the automatic compaction card from `run.compaction`, and `lib/client/run-events.ts` retains it in multi-turn runs.
- `CHANGELOG.md` currently begins at `## [0.1.9]` with no `Unreleased` heading, and `package.json` is at `0.1.9`; Phase 5 atomically bumps both to `0.2.0`. Test files are currently within but approaching their 800-line budgets, notably `tests/agent/loop-features.test.ts`.

### Gaps to fill

- No regression tests assert default Bash, MCP, or git metadata child environment contents or host-secret exclusion.
- Automatic compaction can return unchanged or partially reduced over-budget history, return a misleading "fit" summary, and proceed to the main provider call without a final size check.
- Protected tails, summary insertion, user messages, system prompt, and tool-call arguments are not covered by budget enforcement.
- Subagent over-budget and other non-completed loop failures can be reported as successful empty results.
- Manual `/compact` has no budget status or warning, no required budget fields across all return paths, and no consistent stale-refusal recomputation.
- Existing artificial-budget tests will break under enforcement and need deliberate updates, including preserving small-model routing coverage.
- Docs currently describe compaction as summarized rather than explicitly documenting the character-history budget, message-set difference, and rejection/trimming behavior.
- The six compaction edge cases, preflight boundary cases, retained-preservation invariants, and full loop behavior lack direct regression tests.
- No e2e coverage is planned for the automatic over-budget error or manual warning toast.
- Multi-turn compaction-card persistence is not specified or tested.

---

## 4. File structure (surgical changes)

### New files

Add a small neutral environment module and focused test files to keep existing test files within the 800-line budget and keep concerns separate:

```text
lib/child-environment.ts
```

Shared minimal child-process environment builder using only the fixed allowlist, explicit fallbacks for missing or empty `PATH` (`/usr/local/bin:/usr/bin:/bin`, documented as POSIX-assumed), `HOME` (`os.homedir()`), and `TMPDIR` (`/tmp`), a server-only docblock for the `node:os` import, and no injected `NODE_ENV`. Imported by `bash-run.ts`, `mcp.ts`, and `prompts.ts` without introducing a `tools`/`agent` dependency cycle.

```text
tests/agent/compaction-budget.test.ts
```

Regression tests for the six over-budget cases, preflight skeleton and wrapper boundary, final summary insertion, retained-message preservation, tool-call pairing, and successful realistic-budget compaction.

```text
tests/agent/subagent-failure.test.ts
```

Foreground, background, and completed-empty subagent failure/success propagation tests.

```text
e2e/context-budget.spec.ts
```

Deterministic user-visible e2e coverage for the automatic over-budget fatal error and the manual `/compact` warning/refusal/resync behavior. Automatic coverage seeds known oversized history and uses preflight rejection before any model request; manual coverage controls the `/compact` response while using a real seeded session.

### Files to modify

```text
lib/tools/bash-run.ts
```

Remove `NODE_ENV: 'test'` from `buildEnvironment()`, import/re-export the shared helper from `lib/child-environment.ts`, keep the allowlist, and add a concise invariant comment.

```text
lib/tools/mcp.ts
```

Import the shared child environment helper from the neutral module and preserve the `{ ...buildEnvironment(), ...env }` override precedence.

```text
lib/agent/prompts.ts
```

Replace `collectGitInfo()`'s full `process.env` spread with the shared minimal allowlist plus `GIT_TERMINAL_PROMPT: '0'`; add an optional source-environment parameter for the PATH-shim fake-git regression test; preserve branch, status, and commit collection via standard in-tree discovery, documenting that host `GIT_DIR`, `GIT_WORK_TREE`, and `XDG_CONFIG_HOME` are not forwarded.

```text
lib/agent/compaction.ts
```

Add `DEFAULT_MAX_HISTORY_CHARS`, the discriminated `CompactionResult` with closed over-budget reasons and `trimmedMessages`, shared `contextSummaryContent` wrapper helper, shared safe-trimming helper, preflight skeleton check using matching structure/trimming, final authoritative budget enforcement after summary insertion, truthful statuses/summaries, invariants, `maxChars` and `keepRecent` validation, and precise wrapper/budget wording.

```text
lib/agent/loop.ts
```

Use the shared budget constant, reset `currentMessageId` at each turn start before compaction, handle `over-budget` before any main provider call, emit only successful compaction events, keep error text content-free, and preserve existing multi-turn card behavior.

```text
lib/agent/subagent.ts
```

Check `RunResult.status`, catch `runAgentLoop` rejections before a status exists, and propagate non-completed subagent failures as errors with generic status-specific content-free messages; do not forward raw loop error-event or rejection exception messages.

```text
lib/tools/interactive.ts
```

Ensure only completed empty subagent results use the benign "finished without returning a summary" message; propagate failures as tool errors.

```text
lib/agent/session-compact.ts
```

Import the shared budget constant, add required `maxChars`, nullable `charsAfter`, and `overBudget` fields per return path, document `ok` versus `overBudget` semantics and message-set differences, recompute stale-refusal counts, and preserve existing raw-row compaction behavior.

```text
lib/client/slash-commands.ts
```

Extend `CompactResponse` with required `maxChars`, nullable `charsAfter`, and `overBudget` fields, pin warning/refusal text, treat `ok && overBudget` as a warning requiring resync and refresh, prioritize `error`/`missing-session` messages, and distinguish early versus transaction-refusal `running` wording and warning behavior. Freed-character arithmetic runs only when the result is successful and `charsAfter` is non-null.

```text
tests/tools/bash.test.ts
tests/tools/bash-run-branches.test.ts
tests/tools/mcp.test.ts
tests/agent/prompts.test.ts
```

Add default environment and explicit override regression tests for Bash, setup-path behavior through `runBash`, MCP child processes, git metadata children including host-secret exclusion, and direct shared-helper tests for exact allowlist secret exclusion (including `SECRET_TOKEN`) and safe fallbacks when `PATH`, `HOME`, or `TMPDIR` is missing or empty.

```text
tests/agent/compaction.test.ts
tests/agent/fixes.test.ts
tests/agent/loop.test.ts
tests/agent/loop-features.test.ts
tests/agent/session-compact.test.ts
tests/client/slash-commands.test.ts
tests/api-vercel-gates.test.ts
```

Update existing tests for the new result statuses, enum fields, artificial-budget behavior, preserved invariants, and required compact-result fields in the API gate mock; update `loop-features` small-model routing to a realistic budget; extend client tests for warning text, `error`/`missing-session` precedence, early versus transaction-refusal `running` handling, resync/refresh, and multi-turn card behavior.

```text
README.md
docs/architecture.md
docs/permissions.md
```

Update environment wording narrowly to cover Bash, setup, MCP, and git metadata children, distinguish the internal bubblewrap probe, and avoid unsupported `.env` claims. Update compaction descriptions to use "character-history budget", document automatic versus manual message sets, and describe summarization, bounded in-place trimming, rejection, and manual warning behavior accurately. Remove or qualify the current "serialized history" wording that does not match `historyChars()`.

```text
package.json
CHANGELOG.md
LESSONS.md
```

Atomically update `package.json` `version` to `0.2.0` and create `## [0.2.0] - 2026-12-18` above `## [0.1.9]` in `CHANGELOG.md`, with entries describing the environment fix, compaction budget/reporting fix, and subagent failure propagation. Append concise lesson entries with proof tests.

### Documentation updates

Also review and update:

- Inline comments and docblocks in the modified files so stale descriptions of "fit the budget", "never touches newest messages", `force`, summarizer behavior, and subagent status handling match the new contract.
- Mention the new `lib/child-environment.ts` module in the architecture/module documentation if required by the docs-drift checks; do not add new environment variables, commands, tools, or providers.

---

## 5. Implementation steps (verifiable goals)

Do not start the next phase until the current phase's targeted tests pass and its diff has been reviewed. Do not commit unless explicitly authorized.

### Phase 1: Environment fix and regression tests

- Step: Add Bash child-process regression coverage for the default environment and explicit inline override. Verify the default test fails against the current code because it observes `NODE_ENV=test`.
- Step: Add MCP child-process regression coverage for default unset `NODE_ENV` and explicit per-server override. Verify the default test fails against the current code.
- Step: Add a `collectGitInfo(workspace, sourceEnv = process.env)` source-env seam and a deterministic git-secret test using a PATH-shim fake `git` executable that records its environment to a temp file. Verify the test fails before the environment fix because the fake git observes the injected host secret, then assert after the fix that the secret is absent, `GIT_TERMINAL_PROMPT=0` is present, and existing real-git branch/status/commit tests still pass.
- Step: Add direct helper tests using injected source environments: with an injected environment containing an arbitrary secret such as `SECRET_TOKEN`, other non-allowlisted keys, and non-empty source values for `PATH`, `HOME`, and `TMPDIR`, assert non-allowlisted keys are absent, the returned key set is exactly the fixed allowlist, source-derived values are preserved, and fixed allowlisted values are asserted separately including `CI: '1'` even when the source sets a different `CI`; with separate sources whose `PATH`, `HOME`, or `TMPDIR` is missing or empty, assert they use the POSIX `/usr/local/bin:/usr/bin:/bin`, `os.homedir()`, and `/tmp` fallbacks respectively. Add a concise docblock note that the PATH fallback assumes POSIX.
- Step: Extract `lib/child-environment.ts` with its server-only docblock, remove `NODE_ENV: 'test'` from `buildEnvironment()`, update imports in `bash-run.ts`, `mcp.ts`, and `prompts.ts`, add the allowlist/no-injection comment, and pass `GIT_TERMINAL_PROMPT: '0'` for git metadata. Keep any compatibility re-export. Verify the new Bash, MCP, git, helper, and existing custom-env MCP tests pass.
- Step: Keep documentation wording changes in Phase 5 so this phase stays a reviewable environment-only diff. Leave the internal bubblewrap probe unchanged.

### Phase 2: Automatic compaction contract and enforcement

- Step: Inventory every `maxHistoryChars` and `maxChars` test site with grep and record retune-or-assert-rejection decisions per site, including `loop.test.ts` (400), `loop-features.test.ts` (1, preserving small-model routing), and the two `compaction.test.ts` cases (60,000 and 1,000/8,000 summary). Also record checked-and-unaffected sites: the `maxHistoryChars: 10_000_000` ceilings in loop tests and `fixes.test.ts:188`'s 100,000-char shrink case, which keeps its existing assertions and gains a final `<= maxChars` assertion.
- Step: Add failing compaction tests for the six reproduced scenarios: huge first prompt, huge user message in the protected tail, huge tool-call arguments, kept tail over budget, partial shrink with misleading summary, and summary insertion pushing a near-budget tail over the limit.
- Step: Add a preflight test with an over-budget system prompt/protected tail using the exact candidate skeleton and shared trimming helper, including a boundary test for the empty-summary template; assert the summarizer is not called.
- Step: Add tests asserting a successful compaction with a realistic budget still returns `compacted` or `trimmed`, satisfies `historyChars <= maxChars`, and preserves `unchanged` input array identity; assert retained user messages and retained tool-call arguments remain byte-for-byte unchanged and retained tool-call/result pairings and identifiers remain valid in success and over-budget outcomes, while dropped older messages are summarized.
- Step: Add a test where the summarizer returns an oversized summary or the final candidate still exceeds budget after trimming; assert the final check returns `over-budget` with `summary: null`, `charsAfter === historyChars(messages)`, `trimmedMessages` matches only the returned final candidate rather than accumulating discarded preflight trimming, no summarization retry loop occurs, and the main agent request is not sent.
- Step: Add loop tests that omit the default stub summarizer or use a tracked summarizer, distinguishing summarizer requests (`tools: []`, summarizer system prompt) from main agent requests. Verify no main agent request is sent and the run ends in error with a content-free fatal error event containing budget diagnostics but not prompt content.
- Step: Update artificial-budget tests according to the inventory and add contract tests that invalid `maxChars` values (negative, fractional, `NaN`, `Infinity`, or non-numbers) and invalid `keepRecent` values below 1 or non-integers throw `RangeError`, while `maxChars: 0` is accepted and returns `over-budget` for a non-empty history.
- Step: Implement the shared constant, discriminated result, shared trimming helper, preflight skeleton from actual unavoidable messages, safe trimming on both paths, final authoritative size check after summary insertion, truthful statuses/summaries, invariants, and loop rejection handling without retries.
- Step: Update the existing shrink test in `tests/agent/fixes.test.ts` to assert `historyChars(result.messages) <= maxChars`, and verify all targeted compaction and loop tests pass.

### Phase 3: Subagent failure propagation

- Step: Add failing tests in `tests/agent/subagent-failure.test.ts` for a foreground over-budget subagent, a background over-budget subagent, non-completed result statuses with and without a fatal error event, an unexpected future status value, foreground and background pre-loop `runAgentLoop` rejections before any status exists, a sensitive error-event message that must not leak into foreground or background output, and both late-delivery cancellation and fast-settle abort behavior. Assert the foreground tool result has status `error` with a generic status-specific failure message, the background result is delivered as `[Background subagent failed]` with generic status-specific text, the unexpected status fails through the default mapping instead of becoming success, the pre-loop rejection never exposes its raw exception message in foreground or background output, neither becomes the benign empty-success message, no output includes the sensitive error-event text or over-budget-specific wording from the event, and late-delivery cancellation notes remain cancelled/partial.
- Step: Add a test that a completed subagent with empty text still yields the existing benign "finished without returning a summary" success.
- Step: Implement an exhaustive status mapping with a safe generic `default` branch and `status !== 'completed'` failure propagation with generic status-specific content-free messages in `lib/agent/subagent.ts`; only `'completed'` returns `finalText`; catch `runAgentLoop` rejections and convert them to the generic content-free failure before they reach foreground or background callers; do not capture or forward the raw loop error-event message; ensure every non-completed status fails; adjust `lib/tools/interactive.ts` only as needed to keep benign empty-message behavior scoped to completed results. Verify all targeted foreground, background, cancellation, fast-abort, pre-loop rejection, and existing subagent tests pass.

### Phase 4: Manual `/compact` reporting, UI, and card behavior

- Step: Add tests in `tests/agent/session-compact.test.ts` for every return path in the manual result table, including required `maxChars`, nullable `charsAfter`, and `overBudget` fields; `null` on early running/missing-session and vanished-session refusal; refreshed `charsAfter` on transaction refusals including `reason: 'running'` with `overBudget` true and false; and `reason: 'compacted'` for over-budget success.
- Step: Add client tests in `tests/client/slash-commands.test.ts` for exact over-budget success warning text taking priority over the normal success toast, resync and refresh running on `ok && overBudget`, `error`/`missing-session` precedence suppressing budget warnings, refusal warnings on `nothing-to-drop`, `changed`, and transaction-refusal `running`, the distinct early `running` no-compaction message with no warning, nullable `charsAfter`/`overBudget` handling, and freed-character arithmetic only on successful non-null counts.
- Step: Add tests for multi-turn compaction-card behavior: an earlier successful `compaction` event remains in `run.compaction` across a later fatal error, while an over-budget turn adds no new card.
- Step: Add required `maxChars`, nullable `charsAfter`, and `overBudget` fields and per-reason behavior in `SessionCompactResult`, document `ok` versus `overBudget` semantics and message-set differences, and recompute stale-refusal counts from the refreshed session. Update `tests/api-vercel-gates.test.ts`, whose mocked `compactSessionHistory` result currently omits the new required fields.
- Step: Update `CompactResponse` and slash-command toast logic with pinned warning/refusal text (`chars in history` noun), explicit `overBudget === true` checks, warning suppression for `error`/`missing-session`, refusal warnings including transaction-refusal `running`, distinct early versus transaction-refusal `running` wording, resync/refresh for over-budget successes, and `error`/`missing-session` precedence. Verify targeted manual, client, route, and API-gate tests pass.

### Phase 5: Documentation, e2e, changelog, and full verification

- Step: Update `README.md`, `docs/architecture.md`, and `docs/permissions.md` with narrow environment wording for Bash/setup/MCP/git metadata children (including the POSIX assumption for the `PATH` fallback), internal bubblewrap probe distinction, no broad `.env` claims, character-history budget wording, automatic-versus-manual message-set differences, and compaction-card behavior. Note that token, image, and full-serialized-request limits remain P1.
- Step: Add deterministic `e2e/context-budget.spec.ts` coverage:
  - Automatic path: import a real session with `providerId: 'ollama'` (credential-free, requiresAuth false) and 14 user messages of 20,000 characters each (within the 100,000-character per-message import cap; total 280,000 characters). Sending the 8-character UI prompt `continue` adds one message; the expanded history is 16 messages (system + 14 imported + prompt), `findCut` with `keepRecent: 12` returns cut 4, and the 12 kept messages are 11 imported messages of 20,000 characters plus the 8-character prompt, totaling 220,008 characters. Sending from the UI therefore makes the unavoidable preflight skeleton exceed 160,000 characters and rejects before either a summarizer or main model request. Assert the pinned fatal over-budget error includes the 160000 budget and no assistant reply is rendered; server-side provider requests are not observable from Playwright's page network log, so the pinned error is the observable proof. The summarizer-versus-main distinction remains covered by loop tests with a tracked LLM.
  - Manual path: seed a real session through the import API with known history and intercept `POST /api/sessions/:id/compact` in Playwright to return fixed controlled payloads for `ok && overBudget`, a transaction-refusal `running` over-budget refusal, and an `error` refusal (server-side result construction remains covered by `session-compact.test.ts` with an injected summarizer). Assert the pinned warning text uses `chars in history`, no normal success toast appears, a session detail GET (resync) and a workspace list GET (refresh) occur by counting those routed requests after `ok && overBudget`, refusal cases do not resync, the transaction-refusal `running` payload appends the budget warning, and the `error` refusal suppresses budget warnings.
- Step: Atomically update `package.json` `version` to `0.2.0` and add `CHANGELOG.md` `## [0.2.0] - 2026-12-18` above `## [0.1.9]` in the same Phase 5 change, with entries describing the fixes; do not create an `Unreleased` heading or leave the package version and changelog out of sync. Add `LESSONS.md` entries with proof tests, including the subagent failure-propagation hole and recurring compaction cost note. Do not tag or publish unless explicitly requested.
- Step: Run targeted tests while iterating, then run `bun run check` and verify architecture guard, typecheck, lint, format check, unit tests with coverage thresholds, and production build all pass. Confirm all modified test files stay under the 800-line cap or are split into the planned new files.
- Step: Run `bun run e2e` because the error path, manual compaction warning, and card behavior are user-visible. Verify all specs pass.
- Step: Run `git diff --check` and inspect the final diff for stray generated artifacts or accidental changes. Verify all success criteria above.

### Commit strategy

If the user explicitly authorizes commits, land each phase as its own Conventional Commit: Phase 1 environment fix, Phase 2 automatic compaction, Phase 3 subagent failure propagation, Phase 4 manual compaction and UI, and Phase 5 documentation, e2e, and the atomic `v0.2.0` version/changelog bump (using a version scope for that release commit). Do not commit unless the user asks. Each commit should leave its targeted tests passing; the final phase records the full verification output.

---

## 6. Rollback plan

- If regression coverage reveals an unexpected dependency on an environment variable, identify the specific required variable and pass it explicitly to the relevant child process. Do not restore injected `NODE_ENV=test` or arbitrary `process.env` inheritance. Revert corresponding tests and docs only when the fix itself is being rolled back, not to reintroduce a known security defect.
- Environment implementation files included in a full fix rollback: `lib/child-environment.ts`, `lib/tools/bash-run.ts`, `lib/tools/mcp.ts`, and `lib/agent/prompts.ts`, together with their tests and docs.
- Revert compaction changes in `lib/agent/compaction.ts`, `lib/agent/loop.ts`, `lib/agent/session-compact.ts`, and `lib/client/slash-commands.ts` together so result types, loop handling, manual reporting, and tests remain consistent.
- Revert subagent failure propagation changes in `lib/agent/subagent.ts` and `lib/tools/interactive.ts` together with their tests so foreground and background paths stay aligned.
- Revert all modified test files and new e2e specs with the code, or restore the pre-change test expectations. Do not revert source without their tests and leave the suite inconsistent.
- There are no database migrations or persisted format changes to roll back. Existing sessions, messages, snapshots, and summaries remain compatible with the old code.
- Revert documentation and changelog entries with the code, or leave corrected docs only if the implementation is retained.
- If `v0.2.0` is later tagged or published, revert the atomic version/changelog bump with the relevant fix commit before publishing and rerun the full check and e2e gates; do not leave `package.json` and `CHANGELOG.md` at mismatched versions.

---

## 7. Deployment and CI/CD considerations

- New environment variables: none.
- CI/CD pipeline changes: none beyond running the existing `bun run check` and `bun run e2e` gates.
- New dependencies: none.
- Database migrations: none.
- Infrastructure or configuration changes: none. `CI=1` remains unchanged in this work.
- Feature flags: none. The environment fix and compaction enforcement apply in both local and Vercel hybrid modes, where the same character-history budget and over-budget error reporting behavior remain relevant.
- Version: atomically bump `package.json` to `0.2.0` and `CHANGELOG.md` to `## [0.2.0] - 2026-12-18` in Phase 5; no `Unreleased` heading or mixed-version state. Tag or publish only if separately requested.
