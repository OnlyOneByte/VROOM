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

## Change (docs/deployment.md, Restore drill section; round 6, TPM's exact shell)

1. `dir=$(mktemp -d) || exit 1` comes first, then
   `log=$(mktemp "${TMPDIR:-/tmp}/vroom-drill-log.XXXXXX") || exit 1`, then
   `name="vroom-drill-$(basename "$dir")"`. The name comes from this run's own temp directory, so a
   retry from the same shell, or a drill in another shell, gets a different name and its trap can
   never remove another run's container. The trap is armed only after all three are set, so it never
   writes to a path built from an unchecked variable. The backend runs as `docker run -d --name "$name"`
   with no `--rm`, so a backend that exits at start keeps its logs until the trap reads them.
2. `trap 'drill_cleanup "$?"' EXIT`; `drill_cleanup` starts with `set +e` (the exit status is passed
   in as `$1`, because `set +e` itself resets `$?`):
   - non-zero status: `docker logs "$name" >"$log" 2>&1` and print `drill backend log: $log`;
     otherwise `rm -f "$log"`;
   - `docker rm -f "$name"`;
   - `rm -rf "$dir"` only when `docker ps -a --filter "name=^${name}$" --format '{{.Names}}'` exits 0
     and prints nothing; otherwise (Docker unreachable, or the container still listed) print
     `warning: Docker did not confirm drill container $name is gone, so $dir was left in place` and
     keep `$dir`.
3. Health probe: up to 6 tries, 5 s apart, of
   `curl --fail --silent --show-error --max-time 10 .../health`; after the last failure `exit 1`,
   which reaches the trap. Chained after the backend start with `&&`.
4. Prose under the block explains the above. The Public instance first-drill bullets point at the
   printed log path, and the warning's cleanup removes the named container, then the directory.

Paths covered: `mktemp` fails -> exit 1 before the trap exists, nothing written; restore fails ->
log holds Docker's "no such container", container absent confirmed -> directory removed;
`/health` fails, answers 503 or times out -> exit 1 -> log saved, container removed, absence
confirmed -> directory removed; Docker unreachable or container still listed -> warning, directory
kept; `/health` passes -> log file removed, container removed, directory removed.

## Test guard

`backend/src/__tests__/deployment-examples.test.ts`, text-level (TPM settled): the `dir`, `log`,
`name` lines in that order right after the `export`, before the trap and any `docker run`, and no
`$$`; every redirect in the block targets `"$log"` or `/dev/null`, and `rm -rf` appears once; the
trap line and the exact `drill_cleanup` body; the probe's `curl` flags and 6-try cap.

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Name derived from the run's mktemp directory (`vroom-drill-$(basename "$dir")`) | two-way | edit one doc block | nothing |
| Delete `$dir` only when `docker ps -a` exits 0 and lists nothing; else warn and keep | two-way | edit the trap | nothing; leaves at most one temp dir, which the warning names |
| Failure log in its own checked `mktemp` file; removed on success | two-way | edit the trap | nothing |
| Bounded probe: 6 tries x (5 s + at most 10 s) | two-way | edit the loop | nothing |

## Out of scope (follow-ups)

- The Public instance checklist tells first-time users to paste the lines one at a time; pasting the
  `trap` line into an interactive shell arms it until that shell exits. Pre-existing.
- If `log=$(mktemp ...)` fails after `dir` was made, the empty `dir` stays behind (the trap isn't
  armed yet, by design, so it can't write to an unchecked path).
