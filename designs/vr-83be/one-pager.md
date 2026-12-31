# vr-83be: flaky "a collision with a different identity → email_exists" (resolve-new-user-collision.test.ts)

## Problem

`backend/src/api/auth/__tests__/resolve-new-user-collision.test.ts` > "UNIQUE conflict inside the insert
transaction" > "a collision with a different identity → email_exists, never a cross-account login" failed
in CI on 50c95a87 (twice) and on 0dbe4043 (once, then passed on rerun). Nobody has reproduced it locally:
vr-r6in couldn't, and round 1 of this ticket got 50/50 passes on SQLite and 50/50 on PGlite with
`for i in $(seq 1 50); do bun test <file> || break; done`. The 40 auth Postgres-suite files run together
twice under extra CPU load also passed (599 pass, 0 fail).

The test makes a different-identity UNIQUE conflict by running DDL in the middle of the test:
`CREATE UNIQUE INDEX temp_one_account_id ON user_providers (provider_account_id)` (test:119-121), then
`resolveNewUser`, then `DROP INDEX` in `finally` (test:130). No other test in the suite changes the
schema this way. The test is the only guard on the cross-account branch in `new-user.ts:121-131`: on a
UNIQUE error with no row for the same identity, the result is `email_exists`, never a login.

## What reading the code ruled out (AC2)

1. **Live connections or pool members during the DDL.** SQLite tests share one in-memory connection
   (bunfig.toml concurrency=1, preload.ts:3-4, http-client.ts:178-188). PG uses one PGlite and one lane
   (http-client.ts:80-107, async-postgres.ts:27-33). The raw `ctx.sql` client skips the async DB's gates
   (test-sql.ts:25-60). The only possible interleaving is unsettled background work from an earlier test:
   `createTestApp` settles activity checks and restore jobs (http-client.ts:171-175) but not push
   deliveries (push-service.ts:173,211), server-AI counts (providers/resolve.ts:53) or expense cleanups
   (delete-expense.ts:164). Those would hit the raw seed inserts (test:118) and `failWrites`' raw
   CREATE/DROP TRIGGER (fail-writes.ts:15-31) just as much, and those don't flake. Plausible, not proven.
2. **A different error (23505 vs 25P02, or index creation failing).** Classification walks the cause
   chain for SQLITE_CONSTRAINT_UNIQUE / 23505 (db/dialect/index.ts:170-176,192-194). The failing INSERT
   (new-user.ts:103) is the last statement in the transaction, so nothing runs in an aborted tx before
   ROLLBACK (async-postgres.ts:446-450): no 25P02. CREATE UNIQUE INDEX could fail only on a duplicate
   non-null provider_account_id, and tables are emptied before each test (http-client.ts:255-271 SQLite,
   111-134 PG) with one row seeded.
3. **The dynamic import binding a previous test's database.** `resolveNewUser` reads `appContext()` at
   call time (new-user.ts:67), and the context is installed once per process (http-client.ts:80-94).
4. **Ordering against the 'g-race' tests.** Rows reset between tests; the retry lookup is by
   (domain, provider_type, provider_account_id) (auth-provider-repository.ts:18-32), and
   ('google', 'shared-account-id') never exists, so it can't resolve to u-winner or u-other.

No cause is proven. The one thing unique to this test is schema DDL against a live, shared connection
(and on PG, a schema change that can invalidate cached prepared plans for `user_providers`), so the
design removes it rather than guessing at the race.

## Options

| | Option | Keeps the guard running | Removes the suspect | Change |
|---|---|---|---|---|
| A | Quarantine: `test.skip` with the `flaky` issue in the name (Flaky-Tests.md, bun test row). Round 1's current diff. | No: "Nowhere until it's fixed" | n/a | 1 line |
| B | **Rewrite the setup to get the conflict from the real schema, no DDL.** Seed `u-other` with a mixed-case email (`New@Example.com`) and a github identity with account id `shared-account-id`; call `resolveNewUser('google', { providerAccountId: 'shared-account-id', email: 'new@example.com' })`, so the retry lookup must also tell the two providers apart by provider_type. The pre-check (new-user.ts:69, case-sensitive `eq`) misses it, the users INSERT (new-user.ts:94) hits `users_email_lower_idx` (sqlite/schema.ts:57, drizzle/0005, drizzle-pg/0000) with a genuine UNIQUE error, the identity retry finds nothing, so the result must be `email_exists`. Keep the same `toEqual({ redirect: emailExists })` and add `userCount()` unchanged plus no `user_providers` row for the new identity. | Yes, on SQLite and Postgres | Yes | ~15 lines, one test |
| C | Find and settle the stray background work in `createTestApp` | Yes | Maybe | Shared test helper outside the lease; no evidence it's the cause |

## Recommendation

**B**, and un-skip. It removes the only shared-state mutation unique to this test, keeps the
cross-account assertion exactly (`email_exists`, never a `userId`), and adds two stronger checks (no new
user, no link for the new identity). The conflict comes from an index production really has, so it tests
the real race (two sign-ups with case-variant emails) rather than a schema that never exists.

Proof: we can't show "fails before, passes after" because the flake doesn't reproduce here. Evidence will be
the 50-run loops on SQLite and PGlite (pass counts), every file in `auth/__tests__`, biome and tsc. If B is
rejected, ship A as it stands and open the `flaky` issue for its number.

Caveat on B: it relies on the pre-check (new-user.ts:69) comparing the lowercased input with `users.email` as stored, while the index is on `lower(email)`. If a later change made the pre-check case-insensitive, this test would return `email_exists` from the pre-check instead of the UNIQUE path. The cross-account guarantee it asserts (email_exists, never a login, nothing created) would still hold, but the UNIQUE branch would lose its guard. Accepted: whoever changes the pre-check would see this test named for the UNIQUE path and rework it.

## Decisions

| Decision | Door | Cost to reverse | Closes |
|---|---|---|---|
| Replace the temp DDL index with a real-schema conflict (case-variant email vs `users_email_lower_idx`) | two-way | Revert one test body | nothing |
| Un-skip the test in the same PR rather than leaving it quarantined | two-way | Re-add `test.skip` with the issue number | nothing |
| No change to `new-user.ts` or shared test helpers | two-way | n/a | nothing |
