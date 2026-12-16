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

## 2026-12-15: errorPersisted polarity and foreign verdicts

Symptom: after a steering POST failed and its resync also failed, the main prompt was not restored even though nothing was persisted. Cause: the resync catch published the negation of the run-started proof, inverting the verdict (not started reads as persisted), and switched-away sends had no verdict channel at all. Guard: publish the per-session proof (`runStartedFor(id)`, keyed by send sequence) directly, and route verdicts for switched-away sends to the originating session scope instead of dropping them. Proof: session-guards e2e covers the failed-resync restoration and the switch-back draft preservation.

## 2026-12-16: Unkeyed run-state verdicts settle the wrong queued send

Symptom: after a stream verdict removed the current send by id, the passive run-status effect settled the next-older queued record instead, silently dropping its failed draft on completion or restoring it early on error. Cause: run-state transitions carried no owning submission, so the effect guessed the queue tail. Guard: stamp the owning submission id on run state at send start and preserve it through every terminal transition; the restore effect settles only that record, terminal states clear the pending index and deferred-verdict flag, and polling decides failure from the server status plus whole-transcript prompt presence. Proof: run-events unit tests cover owner-preserved completion clearing and attachment-aware fallback matching, and the shell resync-failure e2e tests still restore through the polling path.

## 2026-12-16: Prompt proof is not run settlement

Symptom: a stream lost after run_started left the UI frozen in error (or running forever for escalated steering) while the server run continued, because prompt-persistence proof also satisfied the finalizer's polling gate. Cause: one boolean judged both "prompt persisted" and "run finished", and resync ignored running snapshots unless the UI was already running. Guard: only a clean completion proof or a terminal server snapshot settles a run; unsettled sends defer to polling plus a detached per-submission verdict watch, and a running snapshot restores an error-flipped UI to running. Proof: the lost-stream e2e recovers through run_started plus a fatal error to a completed transcript with no alert and no restored draft.

## 2026-12-16: Whole-transcript presence is not persistence proof

Symptom: a deferred watcher searching from index zero settled a vanished repeated prompt ("continue", the /init prompt) as persisted by matching an older identical copy, losing the new draft. Cause: presence anywhere was treated as this submission's evidence. Guard: judge persistence relative to the send-time anchor (preceding server message id) and identical-prompt count, shared by finalizers, polling, and watches; compaction writes likewise refuse when their summarized boundary no longer matches the rows at write time instead of clamping a stale index. Proof: run-events anchor tests cover vanished repeats, and the db compaction test replays a stale boundary against a completed compaction.

## 2026-12-16: Read paths must not reconcile live runs

Symptom: the session detail GET marked a locally running session as error on the first poll, because stale-run reconciliation compared only the observed updatedAt snapshot. Cause: the helper never consulted the local registry, so a live claim looked indistinguishable from a crashed one. Guard: reconciliation returns credible-active whenever the local registry owns the run; only persisted `running` with no local owner is reconciled. Proof: the api gates test starts a real local run and asserts the stored status stays running through reconciliation.

## 2026-12-16: Claimed copies must stay inside each submission's prior boundary

Symptom: a second identical deferred send ("continue") settled as persisted by claiming an older pre-existing copy, so its draft was dropped instead of restored. Cause: the allocator used the total settled match count against the submission's prior count, so an earlier send's new copy pushed the total past the boundary and left the older copy in the second send's unclaimed pool. Guard: each entry's eligible pool is the settled matches beyond its own prior-occurrence boundary (or after its anchor), with claimed copies removed inside that pool, never by whole-transcript totals. Proof: run-events allocator tests cover an anchored first send plus an unanchored second send over one new copy, and two unanchored sends over one new copy and over the older copy alone.

## 2026-12-16: Absence of a snapshot is not non-persistence

Symptom: a deferred verdict watch with no successful detail fetch settled after its tick cap as not persisted and restored a draft the server may have accepted. Cause: the timeout judged a null snapshot as a failed run. Guard: the tick cap settles only from an observed terminal snapshot; watches with no snapshot or a running last snapshot keep waiting for terminal evidence. Proof: the tick cap branch now requires a non-null, non-running last status before settling, so a null snapshot resets the cap instead of judging; allocator tests pin the verdict inputs and the full gates pass.

## 2026-12-16: Two orderings of the same rows diverge after a backdated insert

Symptom: a second `/compact` on an already compacted session always refused as changed with zero savings. Cause: the summarizer window and boundary came from `getSession` order (`created_at`, rowid) while the write transaction read rows by rowid alone, and the first compaction's summary carries a backdated timestamp with the highest rowid, sitting second in one order and last in the other. Guard: the compaction transaction reads rows in `getSession` order and deletes the dropped window by explicit message id, never by rowid range, so validation, summarization, and deletion judge one window. Proof: the session-compact test compacts one session three times, including an immediate second run and a run after fresh appends whose summarized transcript must contain the old boundary message.

## 2026-12-16: A finally must not settle a verdict it delegated

Symptom: a deferred `/init` send lost its restore record before the verdict watch settled, so a non-persisted `/init` never restored its draft. Cause: the slash caller settled every command record as persisted in a `finally`, assuming the stream path had already settled `/init`, but the deferred branch deliberately leaves settlement to the watch. Guard: settlement ownership follows delegation: commands that run locally settle in the caller, and a command that delegated to the stream leaves its record to the stream verdict or watch. Proof: the deferred `/init` e2e holds detail reads at 500 so resync cannot settle, then releases them and asserts the text restores; removing the delegation guard makes it fail.

## 2026-12-16: Terminal snapshots must clear streaming state

Symptom: a stopped or polling-settled partial answer kept rendering as streaming, with its cursor showing and usage metadata hidden. Cause: only a processed `run_completed` event cleared `streamingId`, while stop and polling apply terminal detail transcripts without it, and the stop path aborts the socket before that event can arrive. Guard: every terminal detail application clears `streamingId`, and polling terminal applications clear approvals and questions too, matching the session-refresh cleanup. Proof: recovery-races e2e asserts no streaming cursor and visible usage after stop-fetch recovery and after a lost stream settles by polling.

## 2026-12-16: Set membership cannot spot a new identical entry

Symptom: an attachment added during session creation did not adopt into the created session when the same file was already attached. Cause: the creation-window snapshot was a set of `name:data` keys, so a second identical entry matched the pre-existing copy's key and was treated as old, and a removed-then-reattached file was likewise invisible (net count unchanged). Guard: snapshot the entry references themselves; scoped arrays preserve references through adds and removals, so anything absent from the snapshot is new regardless of key or count. Proof: recovery-races e2e covers both the duplicate-add and remove-plus-reattach windows; disabling the identity filter fails both.

## 2026-12-16: Paths that do not send attachments must not clear them

Symptom: attaching an image and submitting any slash command silently dropped the image, including a successful `/init` that sent text only. Cause: the composer cleared attachments for every non-steering submit and recorded them in the pending payload, but local slash commands settle that record silently and `/init` delegates a text-only send, so nothing ever consumed or restored them. Guard: the composer keeps attachments for slash commands exactly as it already did for steering, records the payload without images so failure restoration cannot duplicate ones that never left, and warns that the path is text-only. Proof: recovery-races e2e covers a local command, a successful `/init`, and a deferred failing `/init` (text restores, attachment count stays one); disabling the slash detection fails the first two.

## 2026-12-16: A queue acknowledgement is not persistence

Symptom: accepted steering queued after a run's final drain could vanish silently when its finish-sweep transcript insert failed: the client had settled the submission on the `{queued: true}` acknowledgement, the insert exception was swallowed, and no log remained. Cause: two different guarantees were conflated, registry acceptance at queue time and transcript persistence at delivery time, and the leftover sweep reported neither failure nor success back. Guard: queued steering settles only from terminal transcript evidence through the deferred verdict watch, like ambiguous acceptance, and the sweep logs failed inserts and claim releases. Proof: a runner test queues a steer into the leftover window with `appendMessage` forced to throw and asserts completion plus the logged failure; a recovery-races e2e queues a steer whose terminal transcript lacks it and asserts the text restores, failing if the acknowledgement settles it early again.

## 2026-12-16: A steer boundary must include the prompts queued ahead of it

Symptom: a failed queued steer with the same text as the in-flight main prompt settled as persisted and its draft was lost. Cause: steer evidence counted only server-backed copies, so a still-local optimistic main prompt was invisible to the prior count and had no assistant anchor yet; once the server persisted the main prompt, the terminal count exceeded the steer's prior and credited the main copy to the steer. Guard: steer evidence counts still-local identical prompts ahead of the steer inside its prior boundary (the main prompt and earlier steers consume matching copies first in queue order), while fresh-send evidence keeps excluding local twins. Proof: run-events tests cover the no-anchor boundary with and without an older server copy plus allocator outcomes; the identical-text recovery-races e2e holds the main stream before assistant_start, queues the steer, and asserts one restored draft, failing if the local count is dropped.

## 2026-12-16: Do not poll for a verdict that cannot settle yet

Symptom: every queued steer started a detached detail poll for the rest of a healthy run, fetching the session every 2.5 seconds even though no verdict can settle before the run ends. Cause: the queue acknowledgement registered an active watch immediately, and watches only receive stream-terminal evidence by fetching. Guard: queued-steer watches register dormant; the owning stream finalizer activates them at stream end, UI-poller deliveries still reach them opportunistically, and a 30-second fallback fetch bounds any missed activation without settling from absence. Proof: the identical-steer e2e counts detail requests during a held healthy stream and asserts zero, then releases the stream and asserts the verdict still restores; registering the watch active fails the count.

## 2026-12-16: Record fallback attempts before fetching, scope activation by generation

Symptom: a failed dormant fallback fetch left the fallback window due, so retries ran every 2.5 seconds during an outage; separately, a stale stream finalizer could activate dormant watches queued behind a newer healthy stream. Cause: the fallback window was refreshed only after a successful running response, and activation flipped every dormant watch for the session regardless of which stream owned it. Guard: record the fallback attempt time before fetching so success and failure both re-arm the widened interval, and tag dormant watches with their stream generation, activating only that generation at stream end. Proof: deferred-watch unit tests cover the due-boundary attempt recording and generation filtering (both fail under mutation); the stale-finalizer e2e holds a first resync, starts a newer run with a queued steer, releases the stale finalizer, and asserts zero detail fetches beside the new stream before its own finalizer settles the steer.

## 2026-12-16: Every stream-end path must settle dormant watches

Symptom: stopping a reloaded running session left a queued steer's verdict pending for up to 30 seconds, so its draft restoration was delayed long after the stop snapshot had already replaced the transcript. Cause: dormant watches relied on a local stream finalizer or UI-poller deliveries to settle, but Stop clears the poller and a reloaded session has no stream, and the stop snapshot was applied only to the screen. Guard: the stop path delivers its generation-checked snapshot to deferred watches and activates the stopped generations (captured before the stop bump, plus the stop generation for steers queued during the stop), keeping activation scoped so a newer stream cannot be woken. Proof: the reloaded-stop e2e loads a running session through polling only, queues a steer, stops, and asserts the failed steer text restores within 10 seconds; removing the stop delivery makes it time out.

## 2026-12-16: A successful abort response is not a terminal snapshot

Symptom: stopping a run whose server was still unwinding froze the screen on the partial transcript, because the post-stop detail still reported running and polling had already been cleared. Cause: only the stop error path restarted polling, while the success path applied whatever snapshot arrived after the fixed delay without checking its status. Guard: when the post-stop detail still reports running, restart polling under the stop generation; polling keeps the aborted verdict while running and its aborted branch applies the eventual terminal transcript. Proof: the unwinding-stop e2e makes the abort succeed, holds the first post-stop detail at running, then releases a terminal detail and asserts the transcript converges; removing the restart makes it time out.

## 2026-12-16: Definitive refusals are not lost streams

Symptom: a fresh send refused with a non-2xx response lost its error reason to a completed rewrite on a terminal resync, or rejoined as a pending prompt on a still-running resync after Stop. Cause: definitive rejections and lost-stream failures shared one error state, so resync treated every error UI as a lost stream to settle or rejoin. Guard: non-2xx sends mark the run definitively rejected (persisted false, no pending index, no deferred verdict); resync preserves that verdict on running and terminal snapshots, and polling converges the transcript while keeping the rejection. Proof: definitive-rejection e2e covers both the terminal overwrite and the still-unwinding rejoin; removing the definitive marking fails both.

## 2026-12-16: Screen ownership guards must not discard session-scoped settlement

Symptom: moving ownership during Stop's detail fetch, or a queue ack landing after its finalizer, left dormant watches asleep until the fallback. Cause: the stop ownership return skipped watch delivery entirely, and activation only reached watches registered at finalizer time. Guard: lost-ownership stop snapshots deliver scoped to the stopped generations and activate them, and ended stream generations are marked per session so late registrations at or below the mark start active. Proof: stale-finalizer e2e covers switching away mid-stop-fetch and an ack held past stream end, both asserting prompt settlement; removing either mechanism times out.

## 2026-12-16: Missing rows are not stale boundaries

Symptom: deleting a session during compaction summarization reported changed instead of missing-session. Cause: the transaction compared the expected tail against an empty row set before checking the session row existed, and the caller prioritized the stale flag over the now-null session. Guard: the transaction refuses missing sessions before boundary classification, and the caller reports a currently missing session first. Proof: a db test deletes the session and asserts no stale flag, and an agent test deletes mid-summarization and asserts missing-session.

## 2026-12-16: Every stop exit path must activate stopped watches

Symptom: a failed post-stop detail fetch left dormant queued-steer watches dependent on the visible poller, so switching away, a new send, or a permanent poller error delayed settlement to the 30-second fallback. Cause: activation ran on the success paths but the catch restarted only the visible poller when ownership was still local. Guard: activating the stopped generations on abort confirmation and in the catch (generation-scoped, marking them ended), independent of poller survival. Proof: the catch-path e2e queues a steer on a reloaded session, fails the stop detail fetch, switches away, releases the terminal detail, and asserts prompt restoration; removing the activations times out.

## 2026-12-16: Ambiguous errors clear only on proven persistence

Symptom: a pre-response transport failure lost its error message and read as completed when the resync terminal snapshot settled the UI, even though the snapshot proved the prompt never persisted. Cause: only non-2xx responses were marked definitive, so resync treated every other error as a settled lost stream and rewrote it to completed without checking the transcript. Guard: on a terminal snapshot, an error UI completes only when anchor-aware evidence proves its prompt persisted; otherwise it keeps its reason with the reflected verdict, while still-running snapshots keep the existing ambiguous rejoin. Proof: the transport-failure e2e aborts the connection pre-response, asserts draft restoration with the alert still visible after resync, and fails if the reflected judgement is forced true.
