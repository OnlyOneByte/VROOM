# Slim backend runtime image: ship only the modules dist/ loads (one-pager)

vr-4n6k, found by vr-u5um. The backend Dockerfile bundles every dependency into `dist/` with
`bun build ... --external tesseract.js --external @tesseract.js-data/eng`. Its production stage
still runs `bun install --production` for the whole dependency tree: 125 packages, about 326 MB
after the tesseract deletions. `googleapis` accounts for 258 MB of that, and `dist/` never
loads any of it. This page proposes copying in only the modules the bundle resolves at runtime,
plus a CI gate that fails if the slim image stops booting or stops running OCR.

## What the bundle loads at runtime

I checked this against the Dockerfile's exact `bun build` output. These are the non-builtin
specifiers left in `dist/`:

| Specifier | How it is reached | Shipped? |
|---|---|---|
| `tesseract.js` (plus `require.resolve` of `tesseract.js/src/worker-script/node` and `@tesseract.js-data/eng/package.json`) | `local-ocr.ts`, the external by design | yes, with its full closure |
| `@aws-sdk/signature-v4-crt` | optional try-require in the AWS SDK | no, and not installed today either |
| `kerberos` | optional try-require in a bundled dependency | no, and not installed today either |
| `node-fetch` | gaxios falls back to it only when there is no global `fetch` | no: Bun always has `fetch`, so the fallback can't run |
| `dns/promises` | Node builtin | builtin |

The tesseract closure comes to 14 packages. In a local walk, `node_modules` goes from 353 MB
to 29 MB after the existing deletions.

## What changes

`backend/Dockerfile`:

- **Builder stage.** A small Bun script, `backend/scripts/runtime-modules.ts`, runs after
  `bun build`. (An earlier round inlined it with a `COPY <<'EOF'` heredoc, which Docker 20.10's
  legacy builder cannot parse, and `docs/deployment.md` supports plain `docker build` on 20.10.)
  Starting from `tesseract.js` and
  `@tesseract.js-data/eng`, it walks `dependencies` and `optionalDependencies` through the
  installed `node_modules`, resolving each package the way Node does: nested `node_modules`
  first, then each parent directory up to the app root. It copies exactly that closure to
  `/runtime/node_modules`, a new directory outside the `/app` build context copy, so a stale
  staging tree in a checkout can't reach the image; the script fails if the directory already
  exists. It prints the package list into the build log. A required package
  that is missing fails the build; an optional one that is absent is skipped. The same `RUN`
  keeps the existing deletions (`tesseract.js-core/*.wasm.js`, `@tesseract.js-data/eng/4.0.0`).
- **Production stage.** No `bun install`, and `bun.lock` is no longer copied, since only the
  install used it. It copies `package.json` (same `bun:bun` chown as today), plus
  `/runtime/node_modules`, `dist`, `drizzle` and `drizzle-pg` from the builder, all root-owned as
  today. The stale comment at the old line 22 becomes: "dist/ bundles every dependency except
  the tesseract.js closure, which loads its worker, core and model from node_modules."
- **Unchanged:** `USER bun`, the writable root-owned layout with `/app/data` chowned to `bun`,
  `ENV`, `EXPOSE 3001`, `HEALTHCHECK`, `ENTRYPOINT ["dumb-init","--"]` and `CMD`. Self-hosters
  change nothing.

`.github/workflows/ci-cd.yml` (needs `team approve`): the backend boot step appears identically
in `check-images` and `build-images`, and an existing test enforces that they match. After
`/health` returns 200, both copies gain a probe:
`docker exec backend-check timeout 60 bun --no-install -e '<probe>'`. The probe runs
`createWorker('eng')` with the same `workerPath` and `4.0.0_best_int` `langPath` that
`local-ocr.ts` uses, then terminates the worker. If the probe fails, the step prints the
container logs and exits 1. `--no-install` stops Bun from auto-installing a missing module, so
the gate fails closed. The step also prints `docker image inspect -f {{.Size}}` so each PR run
records the image size (AC4).

Round 4 adds to `ci-cd.yml`:

- **Dependency scan.** The image no longer carries the manifests of the packages `dist/` inlines,
  so the image scan can't see them. `check-images` lists and `build-images` blocks on fixable
  findings from a Trivy `fs` scan of `backend/` (`bun.lock`), with the same severities as the
  image scans, before the digest is recorded. A follow-up step fails if Trivy inventoried no
  packages from `bun.lock`, so an unreadable lockfile can't pass silently.
- **Dependency findings in code scanning.** Before that gate, `build-images` (backend only) runs
  the same `fs` scan as fixable HIGH,CRITICAL SARIF and uploads it under the category
  `lockfile-backend-<arch>`, so bundled dependencies keep their Security tab alerts. The weekly
  `image-refresh.yml` also lists fixable HIGH,CRITICAL lockfile findings after its image listing.
- **Size against the base.** On a pull request, `check-images` also builds the base commit's
  backend image for linux/amd64 and writes both sizes to the job summary.
- The `images` change filter also matches `backend/scripts/runtime-modules.ts`.

`backend/src/__tests__/deployment-examples.test.ts` adds these tests:

- The production stage runs no install and copies only `package.json`, `dist`, `drizzle`,
  `drizzle-pg` and the runtime modules.
- The Dockerfile's own module `RUN` step, run against `backend/node_modules`, ships exactly the
  closure that `bun.lock` resolves for the two roots, nested packages included, and keeps the
  deletions. The staging directory is outside `/app`, and the Dockerfile uses nothing the
  legacy builder can't parse.
- The script fails when a required module is missing.
- The CI boot gate, run against the existing stand-in backend harness, passes when the probe
  can start a worker and fails when the tree lacks the modules.

No changes under `backend/src` other than that test (AC5).

## Alternatives considered

- **Hard-coding the 14 package names in `COPY` lines.** Simpler, but it silently breaks when a
  tesseract upgrade adds a dependency. The walk fails the build instead.
- **`bun install --production` from a trimmed package.json listing only the tesseract deps.** This
  re-resolves versions outside the lockfile, or needs `--frozen-lockfile` against a lockfile
  that no longer matches, so it is fragile.
- **Bundling tesseract too.** It loads its worker script, its wasm core and the traineddata
  by file path at runtime, so it can't be inlined. That is why it is external today.

## Risks

- **A future dependency that dist/ loads at runtime** (a new `--external`, or a dynamic
  `require` that bun can't inline) would be missing from the image. The `/health` boot gate
  catches anything loaded at startup. Anything loaded lazily would only surface at use, the
  same class as OCR today, which is why OCR gets its own probe. Adding a new `--external` means
  adding it to `UNBUNDLED` in `backend/scripts/runtime-modules.ts`.
- **No docker in the builder container**, so the real image size before and after comes from
  PR CI: the boot step logs the size. The local `node_modules` measurement is 353 MB → 29 MB.

## Decisions

| Decision | Door | Cost to reverse | Closes |
|---|---|---|---|
| The production image ships only the tesseract closure in `node_modules`, with no `bun install` and no `bun.lock` | two-way (the ticket specifies it; the deployment contract of image, user, ports, env, entrypoint and volumes is unchanged) | revert the Dockerfile hunk, one commit | Self-hosters who `docker exec` into the image to run ad-hoc scripts needing other packages can no longer do so. That was never supported: `src/` is not in the image |
| Compute the closure with an inline walk over the installed tree rather than a hard-coded list | two-way | swap the script for `COPY` lines | nothing |
| Add the OCR worker probe and size print to both identical CI boot steps | two-way | delete the lines | nothing; adds a few seconds to each image job |

Release note (the TPM records it): "Smaller backend image (about 300 MB less), no action needed."
