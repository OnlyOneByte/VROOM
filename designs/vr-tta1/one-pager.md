# vr-tta1: deflake "with more resume points than one batch…" (account-deletion-photo-copy.test.ts)

Size S, area backend/auth. One-pager, because the ticket touches `deletion-photo-copy.ts` and its test, and those paths need an approved design.

## Problem

The test from vr-p37g (the batched checkpoint prune) failed once and passed on rerun in CI (pr-3594, commit 3966d00a).
It builds `SQLITE_BATCH_SIZE + 1` (501) resume points, cancels every other leaver, runs `copyPhotosForPendingDeletions` once, and checks three things:
- the run sends 2 statements;
- the prune statement binds nothing;
- the next copy for each sampled leaver resumes where it should, or starts again from the beginning.

## Cause

The test's logic is deterministic:
- every query in it has an ORDER BY;
- the ids are unique;
- the keys come from the test's own `dueSecond`;
- the size comes from the engine's batch constant.

Two things do vary.

1. **Runtime grows with n².** The test makes each of the 501 resume points with a real `copyLeaverPhotos` call. Each call sends 5 statements, and its candidate query does an anti-join over every `photo_ref` in the table (1002 of them). On PGlite that comes to roughly 2.4 ms per call for the join plus about 1.5 ms of planning.
   - Measured on `TEST_DB=postgres`: 3.5 s for this one test on a quiet host, and 10.7 s, 11 s and 18 s under host load.
   - CI runs this suite with coverage on, on a shared runner. There it can hit bun's 30 s per-test timeout (`--timeout 30000`).
   - On SQLite it takes 0.55 s.
   - This is the failure the CI rerun hid.
2. **State left at module level.** `resumeAfter` in `deletion-photo-copy.ts` is a module-level Map that nothing resets between tests or files. Entries from earlier cases carry over. When two reruns start in the same wall second, they share ids and the same `dueSecond`, so a carried-over entry looks like a live one. That changes how many entries the prune sees, and it makes the outcome depend on test order.

There's no product bug. The prune is still one statement that binds nothing, and it forgets cancelled points while keeping the rest.

## Proposed change (16 lines, already in the branch)

`deletion-photo-copy.ts`: two test seams, next to the Map. The project has a precedent for this: `finishedRestoreJobForTests` in `sync/restore-jobs.ts`.
```ts
export function rememberResumePointForTests(request: DeletionRequest, afterRefId: string): void {
  resumeAfter.set(cursorKey(request), { request, after: afterRefId });
}
export function forgetResumePointsForTests(): void {
  resumeAfter.clear();
}
```
`rememberResumePointForTests` writes exactly the entry that `nextCandidates` writes after a full page with `limit = 1`: the key `id:dueAt`, with `after` set to the first ref id.

`account-deletion-photo-copy.test.ts`:
- Add `beforeEach(forgetResumePointsForTests)` in the describe, so each case starts with no resume points.
- Make the 4 sampled leavers' resume points (indices 0, 1, 499 and 500) with real `copyLeaverPhotos` calls, as now. Make the other 497 with the seam.
- Keep the size at `SQLITE_BATCH_SIZE + 1`, the 2-statement assertion, the binds-nothing assertion, and the resumption assertions as they are.

Not in this change: sleeps, timeout changes, quarantine, and any change to product behaviour.

## Evidence

- Time for the describe on Postgres (PGlite): 0.19 to 0.21 s, down from 3.5 to 18 s. On SQLite: 0.17 s, down from 0.55 s.
- `bun test ./src/api/auth/__tests__/account-deletion-photo-copy.test.ts -t 'more resume points than one batch' --rerun-each 50` gives 50 pass, 0 fail. I ran it three times across rounds 1 and 2.
- The guard still bites. I mutated the prune to forget nothing, and then to forget everything. The test failed both times, and I reverted both mutations.

## Alternatives rejected

- **Raise the timeout or add retries.** Flaky-Tests.md forbids both.
- **Shrink n below the batch size.** That stops covering the case the test exists for: more resume points than one batch.
- **Make the candidate query cheaper** (an index, or scoping the anti-join). That changes product SQL and query plans, which is outside an S deflake. It's a possible follow-up if production leaver counts warrant it.
- **Quarantine.** Not needed, because a root fix fits within the lines allowed.

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Add two `…ForTests` exports to `deletion-photo-copy.ts` | two-way | Delete 8 lines and inline the test setup again | nothing |
| Make 497 of the 501 resume points through the seam instead of real copies | two-way | Revert the test loop (3 lines) | nothing; the prune and the 4 sampled resumptions still run the real path |
| Reset `resumeAfter` before each case in this describe | two-way | Remove one `beforeEach` | nothing |
