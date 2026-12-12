# Lessons

Short entries for recurring or non-obvious failure modes. Keep each entry to the symptom, cause, guard, and proof.

## 2026-12-12: Set busy timeout before WAL mode

Symptom: cold opens raced across processes and failed with `database is locked` at the WAL pragma. Cause: journal mode was requested before `busy_timeout`, so the first pragma had no wait budget. Guard: set `busy_timeout` before `PRAGMA journal_mode = WAL` in `lib/db/store.ts`. Proof: the lock reproduction script now completes 240 of 240 cold opens.

## 2026-12-12: Timer fakes must tolerate closed streams

Symptom: a fake SSE timer threw an unhandled error by enqueuing after the controller closed. Cause: timer callbacks outlived abort and completion. Guard: catch closed-controller throws in test stream timers and let abort settle the consumer. Proof: the LLM fallback suite passes without unhandled errors.

## 2026-12-12: Visual baselines capture motion, not just layout

Symptom: desktop screenshots intermittently differed by a few pixels across every text line. Cause: capture could land during entrance motion or before the settled context state painted. Guard: freeze animations in-page, wait for fonts and the context meter, then capture. Proof: the visual suite passes in isolation and in the full e2e run.

## 2026-12-12: Toolchain assertions must be hermetic

Symptom: the doctor test failed on any machine whose Bun version differed from the pin. Cause: the test inherited the real `bun` binary. Guard: shim a `bun` executable that reports the pinned version before running doctor. Proof: `tests/doctor.test.ts` passes on this machine.

## 2026-12-12: Forwarded headers are claims, not identity

Symptom: rotating `X-Forwarded-For` initially created fresh login budgets. Cause: the limiter trusted a client-controlled header by default. Guard: ignore forwarded addresses unless `FORGE_TRUST_PROXY` is set, keep a global failure budget, and reset a bucket when its lockout is served. Proof: the limiter probe script and auth tests cover rotation, lockout, release, and recovery.

## 2026-12-12: Legacy credential keys need a fallback path

Symptom: credentials sealed under the generated file key became unreadable after an env secret was configured later. Cause: v1 decryption selected only the env-derived legacy key once a secret existed. Guard: try the legacy key first, then the generated file key before failing. Proof: crypto round-trip tests cover file-key rows after a later secret is set.

## 2026-12-12: Shared database files make tests lie

Symptom: full-suite runs intermittently failed with database locks while isolated files passed. Cause: omitted store arguments opened the shared on-disk database, and test resets abandoned open stores. Guard: give each Vitest worker a throwaway data directory and close the previous store on reset. Proof: the full suite passes in parallel without lock failures.

## 2026-12-12: Truncation must keep the end that matters

Symptom: an instruction file over the byte cap lost whole rule sections to a mid-file cut, and an oversized lessons log would have kept its oldest entries while dropping the newest. Cause: one head cut served both file shapes, and the cap sat below the size of a well-kept instruction file. Guard: cap instructions at 16KB, cut append-only logs from the tail keeping newest entries, and state any truncation in the prompt. Proof: prompt tests cover a between-caps instruction file loading whole and oversized lessons keeping the newest entry.

## 2026-12-12: Caps leak at their edges

Symptom: quoted assignment values leaked in full past a scan length cap, leaked their tails after an escaped quote, and leaked entirely when unterminated but short of a closing quote. Cause: the regex cap made the quoted branch fail, and the bare-token fallback could not start at a quote character, so oversized secrets matched nothing. Guard: scan quoted values escape-aware through the closing quote with no length cap, mask unterminated quotes to end of input, and never fall back to bare handling once a quote opens. Proof: redactor tests cover escaped quotes before and after newlines, values past the former caps in both modes, and unterminated quotes.

## 2026-12-12: Reading code is a hypothesis, probing is the test

Symptom: a blocklist pattern that read as covering credential files allowed `cat<.secret`, and generic rotation guidance read as complete while omitting the re-save step the provider docs require. Cause: boundary characters and omitted cases are invisible to a skim; only execution showed the gaps. Guard: probe contested behavior empirically (blocklist calls, redactor runs, targeted tests) before claiming blocked, masked, loaded, or correct, and check whether a failing test states the wrong expectation before changing code to match it. Proof: bash security tests cover attached input and output redirections, redactor tests cover the probed leak shapes.

## 2026-12-12: Existence is not wiring

Symptom: `LESSONS.md` sat in the repo root with nothing loading it, `AGENTS.md` was silently truncated by the loader cap, and Husky plus lint-staged config existed with no hook file to trigger them. Cause: file presence was treated as effect, and nobody traced the loading path end to end. Guard: before claiming a file, rule, or hook is in effect, trace who reads it, under what cap, and what triggers it, then delete assisted setups nothing triggers. Proof: prompt tests show lessons loading and symlink refusal, and the Husky removal left `bun run check` as the single gate.
