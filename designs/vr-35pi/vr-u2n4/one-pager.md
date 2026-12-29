# vr-u2n4: Bun 1.4.5 → 1.5.0 for the runtime image, CI and bun-types

Adopts Dependabot #3555 (oven/bun image) and folds in #3565 (bun-types). Size S, area ci.

## Problem

Both Dependabot PRs are red, and that is expected. Since vr-xpmt, `.github/.bun-version` is the one
place the Bun version is set. The guard `backend/src/__tests__/deployment-examples.test.ts` →
"the backend image and every CI job run the Bun in .github/.bun-version" fails any PR that moves only
one of these:

- the `.github/.bun-version` release, which every `setup-bun` step reads through `bun-version-file`,
- both `FROM oven/bun:` stages in `backend/Dockerfile`, which must be exactly `<v>` and `<v>-alpine`,
- the lowest `bun-types` that `backend/package.json` allows, and the `bun-types` that `backend/bun.lock` resolves.

#3555 moves only the image. #3565 moves only the types. Each PR breaks the guard on its own.

## Change (one PR, the head of #3555)

| File | Before | After |
|---|---|---|
| `.github/.bun-version` | `1.4.5` | `1.5.0` |
| `backend/Dockerfile` L1 (builder) | `oven/bun:1.4.5` | `oven/bun:1.5.0` |
| `backend/Dockerfile` L11 (production) | `oven/bun:1.4.5-alpine` | `oven/bun:1.5.0-alpine` |
| `backend/package.json` devDependencies | `"bun-types": "^1.4.5"` | `"bun-types": "^1.5.0"` |
| `backend/bun.lock` | `bun-types@1.4.5` | `bun-types@1.5.0`, from the dispatcher's lockfile regeneration (`lockfile_regen: ["backend"]`). Not edited by hand. |

bun-types 1.5 types `Bun.spawnSync().exitCode` as `number | null`, so the two test helpers that
return it (`biome-musl-fallback.test.ts` `runRunner`, `deployment-examples.test.ts`
`readPostgresImage`) widen their return type to match. That is two lines, types only.

Nothing else changes. No other file names a Bun version: the workflows read the version file, and
`docs/development.md` points at it. Dependabot's config already proposes Bun minors and patches and
ignores majors, so it needs no edit.

## Behaviour

The app code does not change. The images are built and the CI jobs run on Bun 1.5.0 instead of
1.4.5. The Dockerfile keeps its stages, user, env, healthcheck and entrypoint. Self-hosters only
see a newer runtime inside the image.

Release note: the TPM records "The backend runtime image is now Bun 1.5." No release config
(`release-drafter.yml` or other) changes in this PR.

## Verification

- The existing guard tests in `deployment-examples.test.ts` (pinned release, Dockerfile stages,
  bun-types floor, locked bun-types, setup-bun inputs, Dependabot ignores). The locked-bun-types
  test stays red until the lockfile regeneration commit is in, then it passes.
- PR CI judges the rest: backend type-check against bun-types 1.5, the backend tests on Bun 1.5,
  the image build, and the Chromium e2e suite against the built image.
- If CI is red, a fix of 10 source lines or fewer goes into this PR. A bigger fix sets `blocked`
  and names the failing test and the cause.

## Rollback

Revert the PR. All four values go back to 1.4.5 together, and the guard keeps them in step. No
data, schema or backup format is involved.

## Decisions

| Decision | Door | Cost to reverse | Closes |
|---|---|---|---|
| Ship the image, `.bun-version` and bun-types in one PR, on #3555's branch, and close #3565 as folded in | two-way | Revert one PR | nothing |
| Go to 1.5.0 exactly, the release Dependabot proposed, and not a later 1.5.x the container can't confirm | two-way | A one-line bump in all three places, which the guard enforces | nothing |
| Self-hosted images run Bun 1.5 (a runtime minor, which is part of the deployment image) | two-way | Revert and rebuild the image. No data or config contract changes | nothing |
| Have the dispatcher regenerate `backend/bun.lock` and never edit it by hand | two-way | None | nothing |

## Approval needed

- `backend/Dockerfile` needs this design approved.
- `.github/.bun-version` needs `team approve` at needs_user (AC6).
