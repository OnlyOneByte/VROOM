# vr-14jv: Upgrade docs say stop the old backend before starting the new one

## Problem

The vr-k2ag decision made stop-then-start the only supported upgrade: two backend versions running
against one database at the same time can each run their scheduled Google Sheets syncs, and those
can collide. `docs/deployment.md` does not say this anywhere. An operator reading the upgrade steps
could reasonably try a side-by-side or rolling upgrade (start the new container, check it, then stop
the old one).

## Where the upgrade instructions are

- `docs/deployment.md` `### Updates` (line 736): change the image tags, take a backup, then
  `docker compose pull` / `docker compose up -d` (lines 742-746), plus the cron and Tugtainer
  auto-update paragraphs (lines 749-759).
- `#### Upgrading to 0.1.0` / `0.2.0` / `from 0.2.0` (lines 767+): per-release notes, under `### Updates`.
- Public instance checklist, "Upgrades" bullet (lines 1129-1131): repeats pin-a-tag and pull/up.

None of them mentions running one backend per database or stopping the old version first.

## Proposal

Add one paragraph (two sentences) at the end of the general part of `### Updates`, after the
Tugtainer paragraph and before `#### Upgrading to 0.1.0`, so it covers manual, cron and Tugtainer
upgrades alike and is read before the per-release notes:

> Run one backend version per database: stop the old backend before the new one starts, and never
> run the two side by side or as a rolling upgrade, because both would run their scheduled Google
> Sheets syncs against the same database and those can collide. `docker compose up -d` already stops
> the old container before it starts the new one; with
> [several backend instances](#several-backend-instances), stop all of them first.

This text is already in the branch at `docs/deployment.md:761-765` (diff against `origin/team/vr-hm6m`
is these 6 added lines only). Nothing else changes: no code, no other section, no compose or stack file.

### Why "one backend *version* per database", not "one backend per database"

`### Several backend instances` (line 1054) documents several backend processes behind a load
balancer on one database (Postgres row locks, shared Redis rate limits) as supported. A flat "one
backend per database" would contradict it. The collision the decision is about is two *versions*
running at once, so the paragraph says one version per database, and tells multi-instance operators
to stop every instance before starting the new version. If the TPM wants the literal "one backend
per database" instead, the second sentence changes and line 1054's section would need a matching
caveat (out of this ticket's "that section only" scope).

### Why not also edit the Public instance checklist bullet

AC2 limits the change to the upgrade section. The checklist bullet runs `docker compose up -d`,
which already stops before it starts, so it isn't wrong; it just doesn't repeat the rule.

## Testing

Docs only; there is no doc-content test for this section. Evidence is the diff and CI's docs checks
(the `no-code-comments` scan and markdown link check, if any, see the anchor
`#several-backend-instances`, which resolves to the heading at line 1054).

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| State stop-then-start as the only supported upgrade in `### Updates` | two-way (it is what the ticket and vr-k2ag specify) | edit one paragraph | nothing new; vr-k2ag already ruled out rolling upgrades |
| Word it as one backend *version* per database, keeping multi-instance on one database supported | two-way | reword one sentence | nothing; keeps `### Several backend instances` true |
| Put it after the Tugtainer paragraph, before the per-release notes | two-way | move a paragraph | nothing |
| Leave the Public instance checklist "Upgrades" bullet as is | two-way | add a clause there in a later ticket | nothing |

## Open question for the TPM

Approve the "version" wording above, or ask for the literal "one backend per database" (which then
needs a follow-up to reconcile `### Several backend instances`).
