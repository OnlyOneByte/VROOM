# vr-znw3: Keep PROVIDER_ENCRYPTION_KEY apart from the database backups, in every doc

## Problem

`PROVIDER_ENCRYPTION_KEY` (AES-256-GCM, `backend/src/utils/encryption.ts`) is the only protection
for stored provider credentials: Google Drive/Sheets refresh tokens, S3 keys, WebDAV passwords
and LLM API keys. `docs/deployment.md` contradicts itself on where to keep it. Four places
(:80, :593, :1178, :1198) say to keep it apart from the database backups. Four others say to keep
it with them:

| Where | Text today |
|---|---|
| `docs/deployment.md:701` (Postgres backups) | "Keep `PROVIDER_ENCRYPTION_KEY` with the backup, as on SQLite." (the SQLite advice actually says the opposite) |
| `docs/deployment.md:921-922` (rotation, step 4) | "Back up the new key with the database." |
| `docs/examples/.env.example:40` | "Back the key up with the database: …" |
| `docs/examples/portainer-stack.yml:146` | "back it up with the database — …" |

An operator who follows any of those four keeps the key next to the `pg_dump` files or the SQLite
backup. Anyone who gets hold of that backup can then decrypt every user's third-party credentials.

## Proposal

Change wording only, so all four match `docs/deployment.md:80`: back the key up, but keep that
copy apart from the database backups so a leaked backup doesn't also expose the stored provider credentials. Each one still says
to back the key up, because losing it means every stored credential is lost and every provider
has to be reconnected.

| Where | New text |
|---|---|
| `deployment.md` Postgres backups | "Back up `PROVIDER_ENCRYPTION_KEY` too, but keep that copy apart from all the database backups (dumps, snapshots and point-in-time recovery alike), as on SQLite, so a leaked backup doesn't also expose the stored provider credentials. The key encrypts only those credentials: the rest of a dump is readable as it stands, so guard the backups themselves as you would the database." |
| `deployment.md` rotation step 4 | "Back up the new key, apart from the database backups." |
| `.env.example` comment | "Back the key up, apart from the database backups, so a leaked backup doesn't also expose the stored provider credentials: if the key changes, those credentials no longer decrypt and every provider has to be reconnected." |
| `portainer-stack.yml` comment | "back it up, apart from the database backups — if it changes, stored provider credentials no longer decrypt" |

The two example files change only in `#` comment lines. No YAML key, value, service, env
var name or placeholder value changes, so anyone who has copied these templates gets the same
configuration as before.

### Guard (CLAUDE.md "Leave a guard")

One new test in `backend/src/__tests__/deployment-examples.test.ts`:
"no deployment doc tells operators to keep the encryption key with the data". It joins the prose
of the stack files, `.env.example` and `deployment.md` (with `#` comment markers stripped and line
breaks collapsed, so a sentence that wraps still matches) and fails on any
"back … up / keep / store … with the database|backup|dump". It also asserts that its own pattern
matches the old rotation sentence. Run against the docs at the base commit, it finds all 4 old
lines. Against the new wording it finds nothing. The only other match for the ticket's
`rg -n -i 'with the (database|backup)'` is `deployment.md:1115` ("upload with the backup's size"),
which isn't about the key.

A second test, "every encryption key passage still says to back the key up apart from the
backups", checks the other half: each passage about the key (`deployment.md` :80, Postgres
backups and rotation; the `.env.example` comment block; the Portainer comment) must still say
to back it up, apart from the database backups. Deleting that advice from any one of them fails it.

## Out of scope

- No code, config or env-name changes. No change to the key's format or to how rotation works.
- The sections that are already right (:80, :593, :1178, :1198) stay as they are.

## Decisions

| Decision | Door | Cost to reverse | Closes |
|---|---|---|---|
| Change only the wording of the four lines, to match `deployment.md:80` | two-way | Revert a doc and comment diff. Nothing reads these comments | nothing |
| Touch only `#` comment lines in `.env.example` and `portainer-stack.yml`, leaving keys, values and placeholders as they are | two-way | Nothing to undo: copied templates behave the same | nothing |
| Add a prose guard test over the deployment docs and templates | two-way | Delete one test and two helpers | nothing; future wording only has to avoid "keep/back up … with the database/backup" |

## Status

The change and the guard are already written on this branch (round 1). After approval, the next
round runs `check` and reports.
