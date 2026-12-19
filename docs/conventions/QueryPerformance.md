# Query performance checklist

Every statement is a round trip. On SQLite that costs little, but on a networked Postgres each one is a full network round trip (1 ms or more), so a request with 40 statements spends 40 ms or more just waiting. Use this checklist whenever you add or change a query.

Fewer round trips outrank keeping the current structure. A bigger change, such as a new query shape, a different layer boundary or a reworked permission or repository API, is fine when it cuts round trips and is proven with parity tests on both SQLite and Postgres.

## The checklist

1. **Count the round trips of the request.** Trace the route (below) before and after the change. The number to watch is the whole request: middleware, permission checks, the handler and the work after it.
2. **No query in a loop.** A query inside `for`/`map` over rows, members, cars or dates is an N+1. Load the whole set with one `IN (...)` query or a join, then loop in memory. `Promise.all` over queries is still one round trip per item.
3. **Read once, pass the row down.** If the route already loaded the vehicle, the preferences or the resolver, hand that row to the helper instead of letting the helper read it again. The request resolver from `authorize()` is the permission answer for the request: don't build a second one.
4. **`INSERT ... RETURNING` / `UPDATE ... RETURNING`** instead of a write followed by a select of the same row.
5. **`ON CONFLICT` for idempotency.** `INSERT ... ON CONFLICT DO NOTHING RETURNING` replaces "select, then insert if missing", along with its race and its savepoint.
6. **An index for every new `WHERE`, `JOIN` or `ORDER BY` column.** Put the `EXPLAIN QUERY PLAN` (SQLite) or `EXPLAIN` (Postgres) output in the PR. `SCAN <table>` or `Seq Scan` on a table that grows with user data needs an index. A partial index (`... WHERE status IN (...)`) only serves queries whose own `WHERE` repeats that condition as literal text, not as a bound parameter.
7. **Bounded lists.** Every list endpoint has a `LIMIT` or paging. Never return or load "all rows" of a table that grows with use.
8. **Non-critical work after the response.** Sync bumps, activity tracking, push sends and cache refreshes must not hold the response. Start them without awaiting them in the handler, and make sure they catch their own errors.
9. **Same behaviour on SQLite and Postgres.** Use the portable helpers in `src/db/dialect/`. Run the change's tests on both (`TEST_DB=postgres`, see `Testing.md`), and check the plan on both.
10. **Transactions only as wide as needed.** A transaction holds the one SQLite connection. Do reads that don't need its consistency before it, and network calls and file I/O outside it. Use a nested transaction (savepoint) only where a failing statement is caught.
11. **Lock what a check reads, on Postgres.** Postgres runs with several backend instances, and READ COMMITTED doesn't stop two transactions from passing the same check. Lock rows with the helpers in `src/db/row-locks.ts`; on SQLite they do nothing, because its single writer already serializes writes.
    - A check that compares against the locked row itself costs nothing extra: put `ownerCurrency()` (`FOR KEY SHARE`) in the write's own statement, and the currency change takes `FOR UPDATE` first.
    - A check over other rows, such as trip overlap or odometer order, needs `lockVehicles()` as its own earlier statement in the transaction. The statement after the lock then reads a fresh snapshot. A lock in the same statement would not help, because the statement keeps the snapshot it started with.
    - For a write that is a single statement, use `writeUnderLocks()`. Outside a transaction it sends BEGIN, the lock, the write and COMMIT together in one pipeline, so they cost one round trip, the same as the write alone. Inside a transaction it runs the lock and then the write.
    - The pipeline relies on Bun pipelining prepared statements. Bun prepares a statement the first time a connection runs it, so the first call on a connection takes a few round trips and later calls take one. The guard can't stop the write partway, so the write must check its own conditions and change nothing when they fail.
    - `src/db/__tests__/row-locks-two-connections.test.ts` proves the locks on a real server (`bun run test:postgres-locks` with `POSTGRES_LOCK_TEST_URL` set).

## Measuring

The trace helper is `backend/src/test-helpers/query-trace.ts`. `traceRequest(send)` reports two counts, on whichever database the test runs:

- **Round trips before the response**: the statements sent before the request returned, including BEGIN/COMMIT. While a trace runs, each statement first yields one event-loop turn, on SQLite as well as on Postgres. So work that the request starts without awaiting (`void promise`, a `.catch()` without `await`) at the end of the request falls after the response. Un-awaited work started earlier can still interleave with later awaited statements and count before the response.
- **Detached round trips**: the statements sent after the response. The helper counts a statement as in flight from the moment it is issued, and waits until nothing is in flight and nothing new has been sent for three event-loop turns. That is deterministic for work made of database calls. Limit: detached work that waits on a timer or other non-database I/O before its next statement is not waited for, and its later statements go uncounted. Keep detached work to database calls, or give it a settle hook and await that in the test.
- A traced statement runs one event-loop turn later than it would untraced. A statement a transaction callback leaves un-awaited can therefore fail as a late query under a trace. That is the bug the late-query check exists to catch, so fix the missing `await`.

It also returns the repeated SQL and the full SQL text of both parts.

- **Round-trip budgets:** `backend/query-budgets.json` holds, per key route, a budget for round trips before the response on each database (`sqlite`, `postgres`) and one for detached round trips (`detached`). Each budget is the measured count plus `margin` (1), so one extra round trip still passes, and two fail. A `detached` budget of 0 stays 0 when the route has no detached work, so adding any detached work means setting its budget on purpose. `backend/src/__tests__/query-budgets.test.ts` runs in Backend Tests and Backend Tests (Postgres). It fails when a route goes over a budget, naming the most repeated statements; when a route answers with an error status; and when a route becomes faster than its budget minus the margin, so the PR that speeds a route up lowers its budget too. Raise a budget only with a reason in the PR. `POST /api/v1/expenses` is measured as the form sends it (with a `clientId`) on a car without car sharing.
- **Every route:** `QUERY_TRACE=out.json bun test src/__tests__/query-paths.test.ts` (add `TEST_DB=postgres` for Postgres) traces all routes in the permission route map against a seed of 5 cars with 2,000 expenses each. It reruns the sweep with 10x fewer rows to show what grows with data, and lists every scan from EXPLAIN. It is skipped unless `QUERY_TRACE` is set.

## In the PR

Tick the "Queries" box in the PR template. Give the round trips before and after for the routes you changed, and the EXPLAIN output for any new query shape.
