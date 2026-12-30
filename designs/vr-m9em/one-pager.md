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

## Change (docs/deployment.md, Restore drill section; revised in round 5 per TPM review)

1. Pick the drill backend's name before anything starts: `name="vroom-drill-$$"`, then
   `docker run -d --name "$name" ...` with no `--rm` and no id capture. An interrupted start is
   still covered because the trap removes by name; without `--rm` a backend that exits at start
   keeps its logs until the trap reads them.
2. The EXIT trap `drill_cleanup`:
   - `status=$?`, then `set +e` so a failed `docker` call can't abort it under errexit;
   - on a non-zero status, `docker logs "$name" >"$dir.log"` (umask 077) and print that path;
   - `docker rm -f "$name"`; if `docker inspect "$name"` still succeeds, print
     `warning: drill container $name may still be running, so $dir was left in place` to stderr
     and keep `$dir`; otherwise `rm -rf "$dir"`.
3. Health probe: up to 6 tries, 5 s apart, of
   `curl --fail --silent --show-error --max-time 10 .../health`; after the last failure
   `exit 1`, so a 503, a refused connection or a silent server all fail the drill and reach the trap.
   It is chained after the backend start with `&&`.
4. Prose under the block explains the above; the `sqlite3` hint moves to "after the `done` line".
   The Public instance first-drill bullets (TPM-directed) point at the saved log instead of
   `docker logs vroom-drill`, drop "leave `--rm` off", and say how to clean up after the warning.

Paths covered (AC2): restore fails -> no container, inspect fails -> directory removed;
`/health` fails, answers 503 or times out -> exit 1 -> log saved, container removed, then
directory; `/health` passes -> same without the log; Ctrl-C -> EXIT trap fires the same way.

## Test guard

`backend/src/__tests__/deployment-examples.test.ts` parses the drill block (text-level, as the TPM
settled): the name is assigned before the trap and any `docker run`; the trap has, in order,
`status=$?`, `set +e`, `docker logs`, `docker rm -f "$name"`, the `docker inspect` check, the
warning, and the only `rm -rf "$dir"`; the probe has `--fail` and `--max-time` and a 6-try cap.

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Run-unique name chosen before launch (`vroom-drill-$$`) instead of a recorded id | two-way | edit one doc block | nothing |
| Confirm removal with `docker inspect` failing; on success warn and keep `$dir` | two-way | edit the trap | nothing; leaves at most one temp dir, which the warning names |
| Save the backend log to `$dir.log` on failure, drop `--rm` from the backend run | two-way | edit the trap | nothing |
| Bounded probe: 6 tries x (5 s + at most 10 s) | two-way | edit the loop | nothing |

## Out of scope (follow-ups)

- The Public instance checklist (outside this section) tells first-time users to paste the lines one
  at a time; pasting `trap drill_cleanup EXIT` into an interactive shell arms it until that shell
  exits. Pre-existing; AC3 keeps edits inside the Restore drill section, so it goes in a follow-up.
- If `docker run -d` creates the container but fails to start it, the trap still removes it by name.
