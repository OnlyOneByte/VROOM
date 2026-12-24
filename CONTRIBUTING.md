# Contributing to VROOM

Thanks for helping. This page is the short version; the details live in the docs it links to.

## Before you code

- Open or pick an issue first. Each pull request handles one issue.
- Set up the app with the [Development Guide](docs/development.md). Sign-in needs your own
  OAuth app, as described in its "Signing in" section.
- Read the coding rules in [`docs/conventions/`](docs/conventions/) for the area you're
  touching. [`CLAUDE.md`](CLAUDE.md) is the one-page summary: commands, architecture, and the
  rules that matter most. It's written for AI coding agents, and it works just as well for
  people.

## Making the change

- Branch from `dev`, and use [conventional commits](https://www.conventionalcommits.org/)
  (`feat:`, `fix:`, `docs:`, `chore:` and so on).
- Don't add code comments. `backend/src/__tests__/no-code-comments.test.ts` fails CI on any
  comment outside its allowlist, and the few allowed cases are listed under "No comments in
  code" in [`CLAUDE.md`](CLAUDE.md).
- Add or update tests with the change ([`docs/conventions/Testing.md`](docs/conventions/Testing.md)).
- Run validation in every folder you changed, and fix everything it reports:

  ```bash
  (cd backend  && bun run all:fix && bun run validate)
  (cd frontend && npm run all:fix && npm run validate)
  ```

## Opening the pull request

- Fill in the [pull request template](.github/PULL_REQUEST_TEMPLATE.md), and put `Fixes #N`
  on its first line so the merge closes the issue.
- UI changes need before/after screenshots at desktop and mobile width, or a GIF for motion,
  checked against [`docs/conventions/UIQuality.md`](docs/conventions/UIQuality.md).
- Target `dev`. CI must pass: `dev` and `main` both require Backend Tests, Backend Tests
  (Postgres), Frontend Tests and Web Vitals. Frontend Tests includes the Accessibility (axe)
  job, and Backend Tests the 95% backend line-coverage floor. Project policy is that someone
  other than the author reviews the PR before it merges; GitHub doesn't enforce that part.

## Branches and releases

- `dev` is the default branch. Every feature, fix and Dependabot pull request targets it and
  is squash-merged. Only release, hotfix and merge-back PRs (below) differ.
- Dependabot pull requests don't auto-merge. They are reviewed like any other PR, and a
  maintainer merges them once CI passes.
- `main` is what production runs. It moves only by a release PR or a hotfix. Images are
  published from `main`, and the deploy fires on a published release whose commit is on
  `main`. The owner merges every release and hotfix PR into `main`; agents never merge, arm
  auto-merge on, or approve-merge a PR whose base is `main`.
- **Release:** squash the cycle's migrations first (below) and bump `version` to `X.Y.Z` in
  both `backend/package.json` and `frontend/package.json`, then open a "Release vX.Y.Z" PR
  from `dev` to `main` and merge it with a **merge commit**, never a squash. A squash gives
  `dev` and `main` different histories, so the next release PR conflicts, and Release Drafter
  loses the list of merged PRs. Tag the release `vX.Y.Z`: the release build fails unless the
  tag is `v` plus the version in both files, and a pre-release publishes images but doesn't
  deploy.
- **Hotfix:** branch from `main`, open the PR against `main`, then open a PR from `main` to
  `dev` and merge it with a merge commit. Avoid migrations in a hotfix. If one is needed, the
  merge back renumbers the cycle's `dev`-only migrations after it and gives each a journal
  `when` newer than the hotfix's, or production would skip them; the migration guard fails
  until both are done. Until the merge back lands, every `dev` PR fails the guard too, so
  merge it back straight away.
- **Migrations at release:** a migration on `main` never changes, because production has
  applied it. The ones added on `dev` since the last release are folded into one milestone
  migration per database with `bun run db:squash <name>`; see
  [`docs/conventions/DatabaseMigrations.md`](docs/conventions/DatabaseMigrations.md#release-squash).
  CI's migration guard (part of Backend Tests) fails if a migration on `main` changed, or if a
  PR that removes migrations builds a different schema than its base on SQLite or Postgres.

Security problems go through [SECURITY.md](SECURITY.md), not public issues.
