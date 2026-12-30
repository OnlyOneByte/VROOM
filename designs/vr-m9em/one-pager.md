# vr-m9em: Restore drill cleanup removes the drill container before its directory (one-pager)

Size S, area delivery. Follow-up from vr-cghr's review (PR #3613).

## Problem

`docs/deployment.md` § Restore drill runs inside a subshell with `trap 'rm -rf "$dir"' EXIT`.
The drill backend is started with `docker run -d --rm --name vroom-drill ... -v "$dir:/app/data"`
and stopped by a trailing `docker stop vroom-drill`. That stop line only runs if
`sleep 10 && curl .../health` is reached and the shell doesn't exit first; when `/health` fails
(or the user hits Ctrl-C) the trap still deletes `$dir`, the bind mount holding the restored
`vroom.db`, while the backend container is still running on it. The container is left running
against a deleted directory, and nothing tells the user.

## Change (docs/deployment.md, Restore drill section only)

1. Record the drill backend's container id: `cid=$(docker run -d --rm --name vroom-drill ...)`.
   `cid=` is initialised before the trap so the trap never acts on a stale value.
2. Replace the one-line trap with a `drill_cleanup` function set as the EXIT trap:
   - if `cid` is set: `docker rm -f "$cid"`, then poll `docker ps -aq --filter "id=$cid"` up to
     5 times, 1 s apart; an empty answer from a successful `docker ps` clears `cid`;
   - if `cid` is still set (Docker couldn't confirm removal, including `docker ps` itself
     failing): print `warning: drill container $cid may still be running, so $dir was left in place`
     to stderr and do **not** remove `$dir`;
   - otherwise `rm -rf "$dir"`.
3. Drop the trailing `docker stop vroom-drill`: the trap now does it on every path.
4. Update the prose under the block: the trap runs on pass, restore failure and `/health`
   failure; it removes the container by recorded id first, then the directory; on unconfirmed
   removal it warns and keeps the directory. The "add `sqlite3 ...` before the `docker stop` line"
   sentence becomes "after the `curl` line", since that line is gone.

Paths covered (AC2): restore fails → `cid` empty → directory removed (no container exists);
backend starts, `/health` fails or times out → subshell exits non-zero → trap removes container,
then directory; `/health` passes → same; Ctrl-C → EXIT trap fires the same way.

## Test guard

`backend/src/__tests__/deployment-examples.test.ts` (in lease) already parses the drill block.
- The existing prologue pin listed `trap 'rm -rf "$dir"' EXIT` as a fixed line; it is shortened to
  end at `dir=$(mktemp -d)` (otherwise CI goes red on the doc change).
- New test "the restore drill removes its recorded backend container before its directory":
  `cid=$(docker run -d ` is present, `docker stop` is absent, and inside `drill_cleanup`
  `docker rm -f "$cid"` comes before `rm -rf "$dir"` and the "$dir was left in place" warning
  exists. Fails on the base doc, passes with the change.
- Manual evidence: the extracted block run under bash with shimmed `docker`/`curl`/`sleep`
  covering health pass, health fail, and a container that won't go away.

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Identify the container by recorded id (`cid=$(docker run -d ...)`), keep the fixed `--name vroom-drill` rather than a run-unique name | two-way | edit one doc block | nothing; the Public instance checklist's `docker logs vroom-drill` / `docker rm -f vroom-drill` lines (outside this section, AC3) stay valid |
| Confirm removal by polling `docker ps -aq --filter id=` 5×1 s; on doubt, warn and keep `$dir` | two-way | edit the loop | nothing; leaves at most one temp dir behind, which the warning names |
| Remove the trailing `docker stop` (trap does it) | two-way | re-add the line | nothing |
| Adjust the existing prologue pin in deployment-examples.test.ts alongside the new test | two-way | revert the test lines | nothing; needed for "CI is green" in AC3 |

## Out of scope (follow-ups)

- The Public instance checklist (outside this section) tells first-time users to paste the lines one
  at a time and clean up with `rm -rf drill`, a folder name the mktemp-based drill no longer uses;
  pasting `trap drill_cleanup EXIT` into an interactive shell also arms it until that shell exits.
  Pre-existing; AC3 keeps edits inside the Restore drill section, so it goes in a follow-up.
- If `docker run -d` creates the container but fails to start it, `cid` stays empty; with `--rm`
  Docker removes the created container itself and it never mounted `$dir` as a running process,
  so removing the directory is safe.
