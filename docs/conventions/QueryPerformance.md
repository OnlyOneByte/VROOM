# Query performance checklist

Every statement is a round trip. On SQLite that costs little, but on a networked Postgres each one is a full network round trip (1 ms or more), so a request with 40 statements spends 40 ms or more just waiting. Use this checklist whenever you add or change a query.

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

## Measuring

The trace helper is `backend/src/test-helpers/query-trace.ts`. `traceRequest(send)` returns the request's statements, round trips, repeated SQL and the full SQL text, on whichever database the test runs.

- **Round-trip budgets:** `backend/query-budgets.json` holds a budget per key route for each database. `src/__tests__/query-budgets.test.ts` runs in Backend Tests and Backend Tests (Postgres), and fails when a route goes over its budget, naming the most repeated statements. It also fails when a route has become faster than its budget minus the margin, so the PR that speeds a route up lowers its budget too. Raise a budget only with a reason in the PR.
- **Every route:** `QUERY_TRACE=out.json bun test src/__tests__/query-paths.test.ts` (add `TEST_DB=postgres` for Postgres) traces all routes in the permission route map against a seed of 5 cars with 2,000 expenses each. It reruns the sweep with 10x fewer rows to show what grows with data, and lists every scan from EXPLAIN. It is skipped unless `QUERY_TRACE` is set.

## In the PR

Tick the "Queries" box in the PR template. Give the round trips before and after for the routes you changed, and the EXPLAIN output for any new query shape.
