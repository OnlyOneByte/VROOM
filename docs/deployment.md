# Deployment Guide

Self-hosting VROOM with Docker.

## Requirements

- Docker 20.10+ with Compose v2
- 1 CPU core, 512MB RAM, 2GB disk plus database growth. Restoring a backup that includes photos
  needs more: see [Backups with photos](#backups-with-photos)
- HTTPS. The session cookie is set `Secure` when `NODE_ENV=production`, so login does not
  work over plain HTTP in a production container.

## Quick Start

```bash
git clone https://github.com/OnlyOneByte/VROOM.git
cd VROOM
cp docs/examples/docker-compose.yml docker-compose.yml
cp docs/examples/.env.example .env
# fill in .env — at minimum the two Google OAuth values and PROVIDER_ENCRYPTION_KEY,
# whose placeholder is deliberately invalid so an unedited copy fails loudly
mkdir -p data          # the bind-mounted DATA_PATH must exist before first start
sudo chown 1000:1000 data   # the backend runs as uid 1000 and must be able to write vroom.db
docker compose up -d
```

Keep the compose file and `.env` in the same directory: Compose reads `.env` from the
compose file's directory, not from your shell's. Running `-f docs/examples/docker-compose.yml`
from the repo root looks for `docs/examples/.env` and silently starts with every variable
empty.

A container sees only what the stack's `environment:` block passes through, so a variable
added to `.env` and not to that block never reaches the backend.

Delete the `cloudflared` service unless you are using a tunnel — with an empty
`CLOUDFLARE_TUNNEL_TOKEN` it exits on start and is restarted forever.

- Frontend: `http://localhost:3000`
- Backend: `http://localhost:3001`
- Health: `http://localhost:3001/health`

Both example stacks publish the backend on `127.0.0.1` only, so the API port is not open to
the network by default (Docker's published ports bypass host firewalls such as ufw). To use
VROOM from other machines, put a reverse proxy in front that sends `/api/*` to the backend
(see [Reverse Proxy + SSL](#reverse-proxy--ssl)) or use the tunnel.

> **Reaching the backend by IP with no proxy:** if your browser calls the backend at
> `<server-ip>:3001` (`PUBLIC_API_URL=http://<server-ip>:3001`), the loopback-only port above
> blocks that. Add a reverse proxy or the tunnel, or publish on every interface by deleting the
> `127.0.0.1:` prefix in your copy.

Examples in [`docs/examples/`](examples/):

| File | Contents |
|---|---|
| `docker-compose.yml` | backend, frontend, Cloudflare Tunnel; healthchecks; `DATA_PATH` bind mount |
| `portainer-stack.yml` | the same three plus Tugtainer (auto-updater, dashboard on loopback only); named volume, no `DATA_PATH` |
| `docker-compose.litestream.yml` + `litestream.yml` | add-on for `docker-compose.yml`: streams the database to an S3-compatible bucket (see [Continuous backups with Litestream](#continuous-backups-with-litestream)) |
| `docker-compose.postgres.yml` | add-on for `docker-compose.yml`: runs on Postgres instead of the SQLite file (see [Postgres (opt-in)](#postgres-opt-in)) |
| `.env.example` | variable template |

## Environment Variables

`backend/src/config.ts` is the authoritative list.

The example stacks pass through only the variables in their backend `environment:` block. An
optional variable from the tables below (GitHub or OIDC login, web push,
`PRIVATE_PROVIDER_ENDPOINTS`) takes effect only after you add it to that block as well as to `.env`.

### Required in production

The backend logs the missing names and exits at startup without these.

| Variable | Description |
|---|---|
| A sign-in provider | At least one of: `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET`, or `OIDC_ISSUER` + `OIDC_CLIENT_ID` + `OIDC_CLIENT_SECRET` |
| `PROVIDER_ENCRYPTION_KEY` | Exactly 64 hex chars. `openssl rand -hex 32` |

`PROVIDER_ENCRYPTION_KEY` is the AES-256-GCM key for stored provider credentials (Drive/Sheets
refresh tokens, S3 keys, LLM keys). Back it up, and keep that copy apart from the database backups so
a leaked backup can't be decrypted — if it changes, those
credentials no longer decrypt and every provider must be reconnected. Both example stacks pass
it through and `docs/examples/.env.example` carries a placeholder that fails the format check,
so an unedited copy exits with the variable named instead of encrypting with a published key.

Each stored secret is bound to its provider row and names the key that sealed it, so the key
can be rotated without reconnecting anything (see [Rotating the encryption key](#rotating-the-encryption-key)).

There is no session secret: sessions are opaque ids in the database, so nothing is signed with
a configurable key. A `SESSION_SECRET` left over in an older `.env` is ignored.

### Needed for any real deployment

These have defaults, but the defaults only suit localhost.

| Variable | Default | Description |
|---|---|---|
| `GOOGLE_REDIRECT_URI` | `http://localhost:3001/api/v1/auth/callback/google` | Login callback. Set it to `https://yourdomain.com/api/v1/auth/callback/google`. The `/api/v1/auth` prefix is mandatory: a bare `/auth/...` path 404s after consent, because the `/api/*` → `/api/v1/*` compatibility redirect never sees it |
| `FRONTEND_URL` | `https://your-domain.com` in production | Where the backend redirects after login |
| `CORS_ORIGINS` | `https://your-domain.com` in production | Comma-separated browser origins. Doubles as the CSRF origin allowlist, so a wrong value makes every POST/PUT/DELETE fail |
| `PUBLIC_API_URL` | empty | Backend URL as the browser sees it. Empty means same-origin, which is correct behind a single-domain proxy or tunnel. Set it only when frontend and backend are on different origins (e.g. `http://localhost:3001` for the port-mapped quick start) |

### Optional

| Variable | Default | Description |
|---|---|---|
| `BACKEND_PORT` | `3001` | Host port in the example stacks, published on `127.0.0.1` only |
| `FRONTEND_PORT` | `3000` | Host port in the example stacks |
| `ORIGIN` | unset (derived from the request) | Frontend container only. The public origin the server reports, e.g. `https://yourdomain.com`, instead of deriving it from the request headers. Read at startup, so a change needs a container restart, not a rebuild. Leave it unset unless header-derived origins are wrong behind your proxy; an empty value stops the frontend from starting |
| `PORT` | `3001` | Port the backend listens on, from 1 to 65535; anything else stops the backend at startup. The backend Dockerfile and both example stacks set `3001`, so to publish the backend on another host port, change `BACKEND_PORT` in the example stacks or the host side of `-p` with `docker run`. [Without Docker](#without-docker), set it to move the backend off `3001`. The frontend container has its own `PORT`, which the frontend Dockerfile sets to `3000` |
| `HOST` | `127.0.0.1` | Address the backend binds. The default is loopback only, so a direct install is not exposed until you say so; containers need `0.0.0.0` (both Dockerfiles and example stacks set it). The backend exits naming `HOST` if this machine has no such address |
| `DATABASE_URL` | `./data/vroom.db` | SQLite file path (or `sqlite:<path>`; surrounding spaces are ignored). The backend Dockerfile and both example stacks set `/app/data/vroom.db`; the frontend Dockerfile does not set it. Opt-in Postgres (see [Postgres (opt-in)](#postgres-opt-in)): `postgres://user:password@host:5432/database` runs the Postgres migrations at startup and stops with a clear message if the server can't be reached. Any other scheme refuses to start |
| `DATABASE_POOL_SIZE` | `1` | Postgres only; ignored on SQLite, which keeps one writer. How many connections each backend process holds, a whole number from 1 to 64. With `1`, one transaction runs at a time per process. Setting `2` to `4` is the range to try for parallel transactions: up to this many run at once and queries outside a transaction don't wait for them. Every pool size above 1 stays experimental until a separate follow-up changes the default. Keep `1` unless you are testing them. Keep instances × pool size under the server's `max_connections`. An invalid value stops the backend at startup |
| `DATA_PATH` | `./data` | Host directory bind-mounted at `/app/data` by `docker-compose.yml`. Must exist and be writable by uid 1000 (the backend user); for a custom path, run `sudo chown 1000:1000 "$DATA_PATH"` after creating it |
| `WAL_CHECKPOINTS` | `on` | `off` stops the backend's own WAL checkpoints (every 15 minutes, at start and at shutdown), so a replication tool such as Litestream can own them. Leave it `on` without one. SQLite only; ignored on Postgres |
| `LOG_LEVEL` | `info` | `error`, `warn`, `info`, `debug` |
| `TRUSTED_PROXY_IPS` | empty | Comma-separated proxy IPs or CIDR ranges whose `X-Forwarded-For` is honored. It is read from the right: the nearest address that is not a trusted proxy is the client, so an entry a client added itself is ignored. Left unset behind a reverse proxy, every anonymous request shares one rate-limit bucket keyed on the proxy's IP. An invalid entry stops the backend at startup |
| `RATE_LIMIT_STORE_URL` | empty (each process's memory) | A `redis://`, `rediss://`, `valkey://` or `valkeys://` URL, such as `redis://:password@redis:6379`, for running more than one backend instance. Rate limits and `Idempotency-Key` replays are then shared through it. Works with Redis or Valkey (Lua scripting must be enabled); nothing extra to install. Percent-encode special characters in the password. See [Several backend instances](#several-backend-instances). Any other scheme, or a URL that doesn't parse, stops the backend at startup |
| `RATE_LIMIT_STORE_PREFIX` | `vroom:` | Start of every key the backend writes to `RATE_LIMIT_STORE_URL`. Give each deployment that shares one Redis its own, such as `garage-2:`, so they don't share limits or replays. 1–64 letters, digits, `:`, `.`, `-` or `_`; anything else stops the backend at startup |
| `TRUSTED_CLIENT_IP_HEADER` | empty | A header a trusted proxy sets to the client IP, such as `CF-Connecting-IP`. Read only when the request comes from a `TRUSTED_PROXY_IPS` address, and before `X-Forwarded-For` |
| `SIGNUP_MODE` | empty (set by an admin) | Who can create an account: `open`, `approval`, `invite` or `closed`. When set, it wins over the admin setting and locks it. See [Who can join](#who-can-join) |
| `SIGNUP_ALLOWED_DOMAINS` | empty (set by an admin) | Comma-separated email domains allowed to sign up, such as `example.com,example.org`. When set, it wins over the admin setting and locks it. Set but blank counts as unset |
| `PRIVATE_PROVIDER_ENDPOINTS` | empty (automatic) | Which private network targets S3 endpoints and model base URLs may use. Empty, the server decides by itself: while it has one account (the demo garage doesn't count), LAN and loopback hosts are allowed, so your own Ollama or MinIO works out of the box; as soon as a second account exists, providers must use public `https://` hosts, so nobody else can make the server call your LAN or the host itself. Setting a value overrides this either way. Set `allow` to allow every LAN and loopback host, or a comma-separated list of hosts, IP addresses or CIDR ranges, each with an optional `:port`, to allow only those, e.g. `192.168.1.10:11434,minio.lan:9000` for a self-hosted Ollama and MinIO. A host name entry trusts your DNS: it matches whatever private address that name resolves to, so prefer an IP address where you can. A `/0` range is refused; use `allow` for that. Plain `http://` works only for an allowed private target. Cloud metadata and link-local addresses are refused whatever it says. Without `ADMIN_EMAILS`, every signed-in user gets the same reach, so on a server other people can sign in to, set `ADMIN_EMAILS` or list only the targets you need. An invalid entry stops the backend at startup. When this and `BLOCK_PRIVATE_PROVIDER_ENDPOINTS` are both unset, an admin can narrow the automatic choice to a list in Server settings (see [Private network list on the page](#private-network-list-on-the-page)) |
| `BLOCK_PRIVATE_PROVIDER_ENDPOINTS` | off | Set to `1` to refuse every private target even when `PRIVATE_PROVIDER_ENDPOINTS` allows some. `0`, `false`, `no` and `off` (any case) leave it off; any other value turns it on |
| `ADMIN_EMAILS` | empty | Comma-separated sign-in emails that may become this server's first admin. When it is set, only accounts whose role allows private network access (admins, by default) may use private network targets: such an account gets what `PRIVATE_PROVIDER_ENDPOINTS` allows, or every LAN and loopback host when that is empty, however many accounts exist; everyone else's S3 endpoints and model base URLs must be public `https://` hosts. Checked when a provider is saved, tested and used, so it also applies to providers saved earlier. Set it on a home server you share, e.g. `ADMIN_EMAILS=you@example.com`, to keep your own Ollama or MinIO while nobody else can reach your LAN. At startup the backend logs a warning for an entry that isn't an email address, and while no listed address belongs to an active account |
| `DEMO_MODE` | off | Set to `1` to offer a read-only demo garage from the landing page. Anyone who can reach the instance can open it without signing in, for an hour at a time. It is a separate account the server rebuilds with sample data on every start, so it never holds or sees anyone else's data; every change is refused with 403, and it can call only the routes its read-only Demo role covers, so provider, backup, sign-in-method and assistant endpoints are closed to it. Turning it off removes the demo account on the next start. When unset, an admin can switch it on or off in Server settings (see [Features you can switch on the page](#features-you-can-switch-on-the-page)) |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | — | Set both to add a GitHub login button. Callback defaults to `http://localhost:3001/api/v1/auth/callback/github`; override with `GITHUB_REDIRECT_URI`. Register the OAuth app's callback URL as `https://yourdomain.com/api/v1/auth/callback`: GitHub accepts any redirect under it, so login and account linking both work |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | — | Set all three to sign in with your own OpenID Connect provider (Authentik, Keycloak, Pocket ID and the like). The backend reads `OIDC_ISSUER/.well-known/openid-configuration` at startup (5 s timeout); if that fails, or names a different issuer, it logs the error, hides the OIDC button and tries again on a later sign-in request, at most every 30 s. Accounts are keyed by issuer and subject, so changing `OIDC_ISSUER` does not carry sign-ins over: a user whose email already has an account is refused until they sign in another way and link the new identity from Settings → Account. Sign-in uses PKCE, asks for `openid profile email` only, and refuses an account whose `email_verified` is not `true` (the string `"true"` also counts). A refusal logs whether the claim was missing or false. An issuer whose user info leaves the claim out, as Microsoft Entra ID usually does, can't be used for sign-in yet |
| `OIDC_REDIRECT_URI` | `http://localhost:3001/api/v1/auth/callback/oidc` | OIDC login callback. Register it, and the link callback below, with your provider |
| `OIDC_LINK_REDIRECT_URI` | derived from `OIDC_REDIRECT_URI` | Callback for linking OIDC to an account in Settings → Account, `.../callback/link/oidc` |
| `OIDC_PROVIDERS` | empty | More OpenID Connect providers, as a comma-separated list of ids, e.g. `authentik,keycloak`. Each id gets its own button and is set up with `OIDC_<ID>_ISSUER`, `OIDC_<ID>_CLIENT_ID`, `OIDC_<ID>_CLIENT_SECRET` and an optional `OIDC_<ID>_DISPLAY_NAME`, `OIDC_<ID>_REDIRECT_URI` (default `.../callback/<id>`) and `OIDC_<ID>_LINK_REDIRECT_URI` (default `.../callback/link/<id>`); a dash in the id is an underscore in the names (`zitadel-eu` uses `OIDC_ZITADEL_EU_*`). They work like `OIDC_*` above, and each one is turned off on its own when a setting is missing. Accounts are keyed by provider, issuer and subject, so the same person at two providers is two separate sign-ins. Ids are lowercase letters, digits and dashes, start with a letter, are at most 31 characters, and can't be a built-in sign-in id (`google`, `github`, `oidc`, or any added later) or `demo`, `link` or `provider`. Two ids whose settings would share a name, such as `acme` and `acme-link`, are refused. An invalid list stops the backend at startup. Each provider is discovered on its own, and a sign-in request waits only for the provider it uses |
| `OIDC_DISPLAY_NAME` | `Single sign-on` | Button label: "Continue with <name>" |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | — | Web push. All three or the feature stays off. Generate with `bun run vapid:gen` |
| `REMINDER_SCHEDULER_INTERVAL_MINUTES` | `60` | Minutes (1–60) between server runs of due reminders (notifications, pushes and recurring expenses), so they fire without anyone opening the app. At most 60, so every time zone gets a run once its start hour arrives. `0` turns the scheduler off; reminders then run only when a user opens VROOM |
| `REMINDER_SCHEDULER_START_HOUR` | `8` | Earliest hour (0–23), in each user's own time zone, at which a scheduled run fires their reminders. The zone is the one their browser last sent; without one, the server's time is used |
| `SHAREE_PHOTO_CAP_MB` | `500` | Most photo and document storage, in MB, that each person a car is shared with can add to that car owner's storage, counted across all of the owner's cars. Owners are never limited. `0` stops shared members adding any. Owners see each member's usage in the car's Share dialog |
| `SHARE_INVITES_PER_HOUR` | `20` | Most vehicle-share invitations each person can send in an hour, counting new ones and ones sent again. Over it, the API answers 429 with `Retry-After` |
| `SHARE_OPEN_INVITES_PER_VEHICLE` | `10` | Most open invitations (pending and not yet expired) one vehicle can have at once. Accepted, declined, cancelled and expired invitations don't count. Over it, the API answers 429 until one is answered, cancelled or expires |
| `BACKUP_MAX_PHOTO_MB` | `1024` | Most photo bytes, in MB, that a backup made with "Include photos" carries. From `0` to `3072` (a ZIP can't pass 4 GiB). Past it, the oldest photos are left out and the backup records how many. `0` leaves every photo out |
| `COMMUNITY_STATS` | `local` | `off` or `local`. With `local`, users can opt in from Settings › Community comparisons to compare their vehicles with other opted-in owners on this server. Everyone starts opted out. `off` stops the daily job and hides both the settings card and the vehicle comparison. When unset, an admin can switch it in Server settings (see [Features you can switch on the page](#features-you-can-switch-on-the-page)). See [Community stats](#community-stats) |
| `LOCAL_OCR` | `on` | `on` or `off`. The built-in text reader scans receipts on this server's CPU, with no AI model or key, and scans the receipts of a user who has no vision provider of their own, when the server offers none for receipt scanning or their monthly server AI quota is used up (see `SERVER_AI`). A user who chose it as their receipt scanner keeps it, even when they have a vision provider or the server offers one. `off` removes it: Settings no longer offers it and a default saved as the built-in reader is ignored. A user without a vision provider then scans with the server's vision provider while the server offers one and their quota lasts, and is otherwise asked to add one. See [Rate limits](#rate-limits) |
| `SERVER_AI` | `on` | `on` or `off`. With `on`, an admin can offer one of their own AI providers for the assistant, one for receipt scanning, or both, with a monthly request quota per account. Each is a fallback for its capability: an account without a provider of its own for the assistant, or without one for receipt scanning, uses the server's for that capability only while the server offers that capability and the account's requests recorded this month are below the monthly quota. For receipt scanning, an account that chose the built-in text reader as its scanner keeps using it while `LOCAL_OCR` is on, and an account over its quota falls back to it only when it has no eligible vision provider of its own (one that isn't disabled) and `LOCAL_OCR` is on (see [Server AI provider on the page](#server-ai-provider-on-the-page)). Nothing is offered until an admin picks a provider. `off` stops every account from using the server's provider and locks the setting on the page. Each backend process reads it at startup: to turn server AI off, set `SERVER_AI=off` on every backend instance and restart them all |
| `COMMUNITY_STATS_MIN_GROUP` | `30` | The publication threshold T: a group is published only when its noisy owner count reaches it. The guarantee's δ is ½·e^(−(T − 1)/2), about 2.5e-7 at `30` and 4e-5 at `20`. You can raise it but not lower it below `20`, where the backend refuses to start |
| `GOOGLE_PROVIDER_REDIRECT_URI` | derived from `GOOGLE_REDIRECT_URI` | Storage-connect callback. Override only if it must differ from the derived `.../callback/provider/google` |
| `GOOGLE_LINK_REDIRECT_URI`, `GITHUB_LINK_REDIRECT_URI` | derived from `GOOGLE_REDIRECT_URI` / `GITHUB_REDIRECT_URI` | Callback for linking a second sign-in account in Settings → Account. Override only if it must differ from the derived `.../callback/link/google` or `.../callback/link/github` |
| `CLOUDFLARE_TUNNEL_TOKEN` | — | Read by the `cloudflared` service in the example stacks |

### Example production `.env`

```env
GOOGLE_CLIENT_ID=your_client_id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your_secret
GOOGLE_REDIRECT_URI=https://yourdomain.com/api/v1/auth/callback/google
PROVIDER_ENCRYPTION_KEY=64_hex_chars_from_openssl_rand_hex_32
FRONTEND_URL=https://yourdomain.com
CORS_ORIGINS=https://yourdomain.com
LOG_LEVEL=warn
DATA_PATH=/var/vroom/data
```

`PUBLIC_API_URL` is omitted on purpose — the frontend then calls the backend same-origin
through the proxy.

## Google OAuth Setup

1. [Google Cloud Console](https://console.cloud.google.com/) → create a project.
2. APIs & Services → Library → enable:
   - **Google Drive API** — backup and photo storage
   - **Google Sheets API** — Sheets mirroring and restore
   - **Photos Library API** — the Google Photos storage provider: uploading photos and reading back the ones VROOM uploaded
3. APIs & Services → OAuth consent screen → Data Access → add the scopes VROOM requests:
   - `openid`, `../auth/userinfo.email`, `../auth/userinfo.profile` — login
   - `../auth/drive.file` — only the Drive files VROOM creates
   - `../auth/photoslibrary.readonly.appcreateddata` — only the photos VROOM uploaded
   - `../auth/photoslibrary.appendonly` — adding photos to the VROOM album. Asked for only when a
     user adds a Google Photos provider, as an incremental grant, so Drive users never see it
4. APIs & Services → Credentials → Create Credentials → OAuth 2.0 Client ID, type
   Web application, with **all three** authorized redirect URIs:
   - `https://yourdomain.com/api/v1/auth/callback/google` — login
   - `https://yourdomain.com/api/v1/auth/callback/provider/google` — connecting Drive,
     Sheets, or Photos
   - `https://yourdomain.com/api/v1/auth/callback/link/google` — linking a second Google
     account in Settings → Account

   The backend derives the last two from `GOOGLE_REDIRECT_URI`. Leaving one out of the
   console makes that flow fail with `redirect_uri_mismatch`.

   Copy the Client ID and Secret into `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.

Drive, Sheets, and Photos all go through the user's OAuth token — no API key is used.

A personal instance that has not been submitted for Google verification shows an
"unverified app" warning; click Advanced → Continue. To remove it, fill in the OAuth consent
screen Branding tab (app name, support email, logo, home page, privacy policy, terms,
developer contact), set the Audience, and submit for verification. VROOM ships customizable
`/privacypolicy` and `/termsofservice` pages at
`frontend/src/routes/{privacypolicy,termsofservice}/+page.svelte`.

## Deployment Options

### Pre-built images (recommended)

`ghcr.io/onlyonebyte/vroom/backend` and `ghcr.io/onlyonebyte/vroom/frontend`, each built for
`linux/amd64` and `linux/arm64`, so the same tag runs on an x86 server, a Raspberry Pi 4 or 5,
or an ARM VPS such as Hetzner CAX or Oracle Ampere. Every build is scanned with Trivy: a fixable
critical vulnerability stops the tag from being published, and the findings are listed under the
repository's Security tab. A weekly workflow (`image-refresh.yml`, also run by hand) rebuilds the
backend's runtime stage without the build cache, so the next published image carries the current
Alpine package fixes.

| Tag | Published on |
|---|---|
| `X.Y.Z` (e.g. `0.1.0`) | a GitHub release (`vX.Y.Z`), pre-releases included |
| `X.Y`, `latest` | move to the most recently published GitHub release that is not a pre-release |
| `dev`, `main`, `main-<sha>` | every push to `main` |

Version tags carry no `v`: release `v0.1.0` publishes `0.1.0`. `latest` never points at an
unreleased `main` build; use `dev` for that.

Images are built when a release is first published, not when it is edited. Turning a
pre-release into a full release later leaves `X.Y` and `latest` where they were; to move
them, publish the next version as a full release.

`docker-compose.yml` pins `0.2.0`, so it changes only when you edit the tag (see
[Updates](#updates)). `portainer-stack.yml` uses `latest`, because its bundled auto-updater
pulls a new image only when the tag it runs moves, so it follows each release by itself.

### Build from source

The example compose file only names images, so `docker compose build` has nothing to build.
Build both images from the repo root under the names the compose file uses, then start the
stack. Compose pulls only images that are missing locally, so it runs the ones you built:

```bash
docker build -t ghcr.io/onlyonebyte/vroom/backend:0.2.0 backend
docker build -t ghcr.io/onlyonebyte/vroom/frontend:0.2.0 frontend
docker compose up -d
```

Don't run `docker compose pull` afterwards: it replaces your builds with the published images.

### Without Docker

```bash
cd backend  && bun install && bun run build && NODE_ENV=production bun run start
cd frontend && npm ci && npm run build && node build
```

Both read their configuration from the environment; the backend applies migrations on
startup. The backend binds `127.0.0.1` unless `HOST` says otherwise — right for a reverse
proxy on the same machine; set `HOST=0.0.0.0` to accept connections from other hosts.

### Portainer

Paste [`docs/examples/portainer-stack.yml`](examples/portainer-stack.yml) into Portainer →
Stacks → Add Stack, add the environment variables above, and deploy. Then configure the
tunnel hostnames (see [Cloudflare Tunnel](#cloudflare-tunnel)). The `cloudflared` and
`tugtainer` services are optional — delete them if unwanted.

## Reverse Proxy + SSL

Every backend route lives under `/api`. `/health` is only used by the container healthcheck
and needs no external exposure. So: `/api/*` to port 3001, everything else to port 3000.

Do not route `/auth` to the backend: it is the frontend sign-in page. OAuth providers call back to
`/api/v1/auth/callback/*`, which the `/api/*` rule already sends to the backend.

Set `CORS_ORIGINS` and `FRONTEND_URL` to the public origin, leave `PUBLIC_API_URL` empty, and
set `TRUSTED_PROXY_IPS` to the proxy's address so rate limiting keys on the real client IP.

Left unset, the backend sees every request as coming from the proxy. All visitors then share one
set of the limits that apply before sign-in, so one busy or hostile client can make sign-in answer
429 for everyone. Set too wide, a client can claim any address and get a fresh limit each time.

Trust only an address that nothing but your proxy can connect from:

| Setup | `TRUSTED_PROXY_IPS` | `TRUSTED_CLIENT_IP_HEADER` | Required |
|---|---|---|---|
| Backend run directly on the host (no Docker), Caddy or nginx on the same host | `127.0.0.1` | — | `HOST=127.0.0.1` |
| Backend in the example stack, Caddy or nginx on the host | the stack network's gateway, e.g. `172.30.0.1` with the pinned network below | — | the backend published as `"127.0.0.1:3001:3001"` only. The container sees the gateway, not `127.0.0.1`, for every host connection |
| Cloudflare Tunnel (`cloudflared` in the stack) | the `cloudflared` container's fixed address, e.g. `172.30.0.10` | `CF-Connecting-IP` | nothing but `cloudflared` can hold that address (the example keeps dynamic addresses in the upper half of the subnet with `ip_range`). A backend published on `127.0.0.1` only is fine: those connections come from the gateway, which isn't trusted |
| Cloudflare proxy in front of either of the first two | as in that row | `CF-Connecting-IP` (Caddy and nginx pass it through unchanged) | ports 80 and 443 firewalled to Cloudflare's published ranges, or a client can reach the proxy directly and set `CF-Connecting-IP` itself |

Never trust a whole private range such as `172.16.0.0/12` while the backend publishes a port: Docker
can hand on a connection to a published port from the network's gateway, and a LAN may use the
same range. The example compose files pin the stack's network and the tunnel's address for you, and
pass `TRUSTED_PROXY_IPS` and `TRUSTED_CLIENT_IP_HEADER` through empty, which trusts no proxy, until
you set one of the rows above in `.env`. A compose file of your own needs the same pins:

```yaml
services:
  cloudflared:
    networks:
      vroom-network:
        ipv4_address: 172.30.0.10
networks:
  vroom-network:
    driver: bridge
    ipam:
      config:
        - subnet: 172.30.0.0/24
          gateway: 172.30.0.1
          ip_range: 172.30.0.128/25
```

If `172.30.0.0/24` clashes with another network (`docker compose up` reports "Pool overlaps"), pick
another /24 and change the subnet, gateway, `ip_range`, the tunnel's address and `TRUSTED_PROXY_IPS`
together.

Upstreams below use `127.0.0.1` rather than `localhost`: the backend binds one loopback
address (`HOST`, `127.0.0.1` by default), while `localhost` resolves to both families and
which one a proxy dials first depends on the host's resolver.

### Caddy

```
yourdomain.com {
    encode zstd gzip
    handle /api/* {
        reverse_proxy 127.0.0.1:3001
    }
    handle {
        reverse_proxy 127.0.0.1:3000
    }
}
```

Caddy provisions SSL automatically via Let's Encrypt. It caps request bodies only when you
ask it to (`request_body max_size`), so backups and photo uploads need nothing extra here —
unlike nginx below.

The backend gzips its own JSON and CSV responses when the client accepts gzip. `encode`
compresses the frontend's pages too, and leaves responses the backend already compressed as
they are. Caddy compresses nothing without it.

### Nginx

```nginx
server {
    listen 80;
    server_name yourdomain.com;
    return 301 https://$server_name$request_uri;
}

server {
    listen 443 ssl http2;
    server_name yourdomain.com;

    ssl_certificate /etc/letsencrypt/live/yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/yourdomain.com/privkey.pem;

    client_max_body_size 10m;  # the app caps request bodies at 10MB; nginx defaults to 1MB

    gzip on;
    gzip_types application/json text/csv text/css application/javascript image/svg+xml;

    # Restoring a backup uploads a whole ZIP, which the app allows up to 50MB plus
    # BACKUP_MAX_PHOTO_MB plus 1MB for the form (1075MB by default; raise this with that setting), so a
    # backup with photos fits. nginx rejects on Content-Length before the request ever
    # reaches the backend, so this one path needs
    # its own larger cap — raising the server-wide value instead would widen the DoS surface
    # of every other route. The regex covers the unversioned alias, which 308-redirects here.
    location ~ ^/api/(v1/)?sync/restore/from-backup$ {
        client_max_body_size 1075m;
        proxy_read_timeout 11m;
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # A restore can also arrive in parts of at most 50MB each, for proxies that cap every request.
    location ~ ^/api/(v1/)?sync/restore/uploads/[^/]+/parts/[^/]+$ {
        client_max_body_size 51m;
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # Restoring from the uploaded parts can take minutes too.
    location ~ ^/api/(v1/)?sync/restore/uploads/[^/]+/restore$ {
        proxy_read_timeout 11m;
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # Backups, backup downloads and restores can take minutes before answering.
    location ~ ^/api/(v1/)?sync(/backups/download|/restore/from-provider)?$ {
        proxy_read_timeout 11m;
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # So can assistant replies, receipt scans and receipt imports, which wait on the AI provider.
    location ~ ^/api/(v1/)?(assistant/chat|receipts/parse|photos/receipt-drafts)$ {
        proxy_read_timeout 11m;
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /api {
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }
}
```

Regex locations are matched before prefix ones, so the restore block wins over `location /api`.
Without the 10MB `client_max_body_size`, photo and receipt uploads fail at the proxy with 413;
without the restore block, so does every backup larger than 10MB — the one path that must never
be blocked by a limit tuned for JSON payloads.

A backup, backup download or restore sends nothing until it finishes, which can take up to 10
minutes. An assistant reply or a receipt scan waits on the AI provider, and an import from
Google Photos scans up to 25 receipts in a row. nginx closes an upstream that is silent for 60
seconds (`proxy_read_timeout`), so the four blocks above raise it to 11 minutes for those
paths only. Caddy has no such limit by default. Any other proxy in front (a load balancer,
Cloudflare's 100-second cap) needs the same allowance.

nginx's own `gzip` covers only `text/html` unless `gzip_types` names more. The backend already
gzips its JSON and CSV, and nginx passes those through as they are; the two lines above
compress the frontend's pages and assets.

### Cloudflare Tunnel

Exposes a home instance without open ports, a static IP, or certificate management, on
Cloudflare's free plan. You need a domain on Cloudflare and a free
[Zero Trust](https://one.dash.cloudflare.com/) account.

1. Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared. Copy the token into
   `CLOUDFLARE_TUNNEL_TOKEN`; skip the connector install, the `cloudflared` service in the
   example stacks is the connector.
2. Add two public hostnames, `/api/*` first so it matches before the catch-all:

   | Subdomain | Domain | Path | Service |
   |---|---|---|---|
   | *(empty)* | `myvroom.xyz` | `/api/*` | `http://vroom-backend:3001` |
   | *(empty)* | `myvroom.xyz` | `/*` | `http://vroom-frontend:3000` |

   Use the container names, not `localhost` — `cloudflared` runs in its own container and
   resolves the others over the shared `vroom-network` bridge.
3. Cloudflare creates the CNAME itself. Delete any existing A/AAAA records on that name.
4. Point the environment at the public origin:

   ```env
   CLOUDFLARE_TUNNEL_TOKEN=eyJhIjoiYWJj...
   GOOGLE_REDIRECT_URI=https://myvroom.xyz/api/v1/auth/callback/google
   FRONTEND_URL=https://myvroom.xyz
   CORS_ORIGINS=https://myvroom.xyz
   PUBLIC_API_URL=
   ```

   Leave `PUBLIC_API_URL` empty: the browser then calls `/api/*` on the same origin, which the
   tunnel's first route sends to the backend. The example `.env.example` sets it to
   `http://localhost:3001` for the port-mapped quick start, which fails for every visitor
   behind the tunnel.

5. `docker compose up -d`. The connection is outbound-only; Cloudflare terminates TLS.

A backup without photos tops out at 50MB, inside the 100MB per-request limit of Cloudflare's
free plan. A backup with photos can be larger, so the restore page uploads any file over 50MB in
parts of 50MB, and each request stays under that limit. See
[Backups with photos](#backups-with-photos) for how the parts are handled.

Cloudflare also closes a request whose answer takes longer than 100 seconds. The restore page
therefore runs every restore as a job: the request answers at once, and the page checks the job
every 2 seconds until it is done, so a long restore can't time out at the proxy. See
"Restoring as a job" under [Backups with photos](#backups-with-photos).

## Database

One SQLite file at `DATABASE_URL`, in WAL mode — so the data directory holds `vroom.db`
plus `vroom.db-wal` and `vroom.db-shm`. The migrations in `backend/drizzle/` are applied
automatically at startup; there is no manual migration step.

With opt-in Postgres there is no database file: the migrations in
`backend/drizzle-pg/` run at startup instead. The file backup, Litestream and WAL checkpoint notes
below apply to SQLite only, and `bun src/db/checkpoint.ts` says so and does nothing. On Postgres,
the server backup is your Postgres host's own (`pg_dump`, or a managed provider's snapshots and
point-in-time recovery). The in-app backup ZIP is not a server backup on either database: it
exports one account's own data, without other accounts, sessions or roles.

From a checkout, `bun run db:checkpoint:truncate` and `db:checkpoint:restart` in `backend/` run
one checkpoint in that mode by hand. The old names still work but are deprecated:
`db:checkpoint` is `db:checkpoint:truncate`, and `db:checkpoint:force` is
`db:checkpoint:restart`, the lighter of the two despite its name. Switch any cron job that
calls them to the new names.

**Databases created before `0000_baseline` cannot be upgraded in place.** Their migration history
no longer matches the journal. To move one forward:

1. In the old build, Settings → Storage Providers → **Download Backup** saves a ZIP (builds from
   before 2026-03-12 have the button on the **Data Backups** card).
2. Stop the old build and move `vroom.db*` aside.
3. Start the new build, which creates a fresh schema, and sign in with the same account. The fresh
   database gives you a new internal user id; restore re-owns every row to the signed-in account,
   so a backup made under the old id still applies.
4. Settings → **Backups and storage**: reconnect the same storage accounts you used before (the
   same Google account, or the same S3 endpoint and bucket).
5. Settings → **Backups and storage** → **Restore…** → **Upload file**: pick the ZIP, check the
   preview counts, then choose **Replace everything**.

Keep the old file until the restore is verified. What happens to links into the old database:

- **Photos**: each photo is re-linked to the reconnected provider for the same storage account, so
  it displays again. Photos whose storage account isn't connected when you restore stay
  unlinked; their files are still in that storage. Google Drive only lets an app open files that
  same app created, so Drive photos display again only when the new instance uses the same Google
  OAuth client ID. Backups made before 0.1.0 and Google Sheets restores carry no storage
  account details, so they don't re-link.
- **Vehicle shares**: re-invite people once they have signed in to the new instance.
- **Backup and photo storage settings**: set them up again for the reconnected providers.
  Settings you already made for a provider on the new instance are kept.

### Backup

Stop the backend first. Shutdown checkpoints the WAL into the main file, which a hot copy of
`vroom.db` alone does not — the periodic checkpoint only runs every 15 minutes in production,
so a live copy can be missing recent commits.

```bash
docker compose stop backend
cp "$DATA_PATH/vroom.db" ./backups/vroom-$(date +%Y%m%d).db
docker compose start backend
```

To copy without stopping, take all three files (`vroom.db`, `-wal`, `-shm`) together.

VROOM also backs up each account's data to a connected storage provider (a ZIP of CSVs on
Google Drive, an S3-compatible bucket or a WebDAV folder), and can mirror it to Google Sheets
from a Drive provider. Configure them in Settings → Backups and storage after login.

### Restore

```bash
docker compose stop backend
cp ./backups/vroom-backup.db "$DATA_PATH/vroom.db"
rm -f "$DATA_PATH/vroom.db-wal" "$DATA_PATH/vroom.db-shm"
docker compose start backend
```

Deleting the stale `-wal`/`-shm` matters: left behind, they belong to the replaced database.

In-app restore from a provider's backup ZIP, an uploaded ZIP or Google Sheets lives in Settings → Backups and storage → Restore….

### Continuous backups with Litestream

[Litestream](https://litestream.io) copies every change to the database to an S3-compatible
bucket within seconds, so a lost disk costs seconds of data, not a day. Cloudflare R2's free tier
covers a typical instance.

1. Create a bucket and an API token that can read and write only that bucket.
2. Copy `docs/examples/docker-compose.litestream.yml` and `docs/examples/litestream.yml` next to
   your `docker-compose.yml`, and add to `.env`:

   ```env
   LITESTREAM_ACCESS_KEY_ID=...
   LITESTREAM_SECRET_ACCESS_KEY=...
   LITESTREAM_BUCKET=vroom-backups
   LITESTREAM_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
   ```

3. Start both files together:
   `docker compose -f docker-compose.yml -f docker-compose.litestream.yml up -d`.

The add-on sets `WAL_CHECKPOINTS=off` on the backend: Litestream needs to be the only process
that forces (`RESTART` or `TRUNCATE`) checkpoints, or it has to start a fresh snapshot. SQLite's
own automatic checkpoints still run, and Litestream handles them. With it, stopping the backend no
longer checkpoints either; Litestream carries the WAL. Keep `PROVIDER_ENCRYPTION_KEY` out of the
bucket, in a password manager: a copy of the database without it can't decrypt anyone's provider
credentials, and losing it means everyone reconnects their providers.

### Restore drill

Do this once when you set Litestream up, and then monthly. It never touches the running instance.

```bash
TAG=0.2.0    # the backend tag your stack runs
(
  : "${LITESTREAM_ACCESS_KEY_ID:?set LITESTREAM_ACCESS_KEY_ID first}"
  : "${LITESTREAM_SECRET_ACCESS_KEY:?set LITESTREAM_SECRET_ACCESS_KEY first}"
  : "${LITESTREAM_BUCKET:?set LITESTREAM_BUCKET first}"
  : "${LITESTREAM_ENDPOINT:?set LITESTREAM_ENDPOINT first}"
  export LITESTREAM_ACCESS_KEY_ID LITESTREAM_SECRET_ACCESS_KEY LITESTREAM_BUCKET LITESTREAM_ENDPOINT
  dir=$(mktemp -d) || exit 1
  log=$(mktemp "${TMPDIR:-/tmp}/vroom-drill-log.XXXXXX") || exit 1
  name="vroom-drill-$(basename "$dir")"
  drill_cleanup() {
    set +e
    status=$1
    if [ "$status" -ne 0 ]; then
      docker logs "$name" >"$log" 2>&1
      echo "drill backend log: $log" >&2
    else
      rm -f "$log"
    fi
    docker rm -f "$name" >/dev/null 2>&1
    if listed=$(docker ps -a --filter "name=^${name}$" --format '{{.Names}}') && [ -z "$listed" ]; then
      rm -rf "$dir"
    else
      echo "warning: Docker did not confirm drill container $name is gone, so $dir was left in place" >&2
    fi
  }
  trap 'drill_cleanup "$?"' EXIT
  docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/litestream.yml:/etc/litestream.yml:ro" \
    -v "$dir:/out" -e LITESTREAM_ACCESS_KEY_ID -e LITESTREAM_SECRET_ACCESS_KEY \
    -e LITESTREAM_BUCKET -e LITESTREAM_ENDPOINT litestream/litestream:0.3.13 \
    restore -o /out/vroom.db /data/vroom.db &&
  docker run -d --name "$name" --user "$(id -u):$(id -g)" -e NODE_ENV=development \
    -p 127.0.0.1:3091:3001 -v "$dir:/app/data" ghcr.io/onlyonebyte/vroom/backend:$TAG &&
  for try in 1 2 3 4 5 6; do
    sleep 5
    curl --fail --silent --show-error --max-time 10 http://127.0.0.1:3091/health && break
    [ "$try" -lt 6 ] || exit 1
  done
)
```

Set the four `LITESTREAM_*` values in your shell first, from a password manager or with
`read -rs NAME`, never as literals typed into the command; the snippet stops if any is unset or
empty. Each `-e` flag passes just that one variable, so the encryption key and the other secrets in
`.env` stay out of the container that holds the backup copy. The restored copy goes into a new,
empty directory that `mktemp -d` makes for this run, and the drill stops if `mktemp` can't make it
or the file for the drill backend's log. The drill backend's container is named after that
directory before anything starts, so each run has its own name and the `trap` can find it even if
you stop the drill while it starts. When the subshell ends, whether the drill passed, the restore
failed or `/health` didn't answer, the `trap` runs `docker rm -f` on that container. It removes the
directory only when Docker answers and no longer lists the container; otherwise it prints a warning
naming the container and the directory, and leaves the directory in place. When the drill fails,
the `trap` first saves the drill backend's log to its file and prints the path; when it passes,
the `trap` removes that file. The drill backend doesn't start if the restore fails.

The drill asks `/health` six times, five seconds apart, waits at most ten seconds for each answer,
and fails if none of them is a `200`. A `200` from `/health` means the restored file opens and
migrates. To check the data itself, add `sqlite3 "$dir/vroom.db" 'select count(*) from expenses'`
after the `done` line and compare its count with the live instance. The drill backend is published on loopback only and never on the live port.

Both containers run as your own user, so the backend can write the restored file and its `-wal`
and `-shm` files. The drill backend gets no `.env`: without the encryption key it can't decrypt
anyone's provider credentials, so its sync and backup jobs never reach users' real storage.
`NODE_ENV=development` lets it start without the key and a sign-in provider.

### Postgres (opt-in)

SQLite stays the default and needs nothing extra. Postgres is for operators who already run one,
or want a managed database. Set `DATABASE_URL=postgres://user:password@host:5432/database`
(`postgresql://` works too). At startup the backend connects, runs the migrations in
`backend/drizzle-pg/`, and stops with `Could not connect to Postgres at host:port/database: …`
if it can't. That message names the host and database, never the user or password.

With Docker Compose, add `docs/examples/docker-compose.postgres.yml` on top of
`docker-compose.yml` and set `POSTGRES_PASSWORD` in `.env` (letters and digits only, since it
is part of the URL):

```bash
docker compose -f docker-compose.yml -f docker-compose.postgres.yml up -d
```

- **Connections.** Each backend process opens `DATABASE_POOL_SIZE` connections (default 1) and
  keeps them. A long transaction, such as an import or a currency change, holds one of them; when
  all are busy, the next database call waits. A call still waiting after a second logs a warning,
  and one still waiting after 15 seconds gives up with a 503 so the client can retry. If those
  warnings recur, run more instances within the server's `max_connections`, or try the
  experimental larger pool (`DATABASE_POOL_SIZE` from 2 to 4).
- **Keep Postgres private.** The example publishes no Postgres port: only containers on the
  stack's network can reach it. If you need to reach it from the host (for `psql` or a backup
  job), publish it on loopback only with `"127.0.0.1:5432:5432"`, never a bare `5432:5432`.
  For a remote machine, use an SSH tunnel rather than a wider publish. A managed Postgres
  belongs on a private network, not a public endpoint.
- **Backups.** The SQLite backup, Litestream and WAL notes above don't apply. Back up the server
  with `pg_dump` or your provider's snapshots and point-in-time recovery:

  ```bash
  docker compose exec postgres pg_dump -U vroom -Fc vroom > ./backups/vroom-$(date +%Y%m%d).dump
  ```

  Back up `PROVIDER_ENCRYPTION_KEY` too, but keep that copy apart from all the database backups
  (dumps, snapshots and point-in-time recovery alike), as on SQLite, so a leaked backup doesn't
  also expose the stored provider credentials. The key encrypts only those credentials: the rest
  of a dump is readable as it stands, so guard the backups themselves as you would the database.

#### Moving from SQLite

**There is no whole-server move from SQLite to Postgres.** A new Postgres database starts empty.
What moves is each account's own data, through the in-app backup:

1. On the SQLite instance, each person exports their data: Settings → **Your data** →
   **Export everything** → **Export**. That saves a ZIP of CSV files.
2. Start the backend on Postgres and have each person sign in, creating their account again.
3. Each person reconnects the same storage accounts they used before, in Settings → **Backups and
   storage** (the same Google account, or the same S3 endpoint and bucket).
4. Each person restores their ZIP: Settings → **Backups and storage** → **Restore…** → **Upload
   file**, check the preview counts, then choose **Replace everything**.

That brings back a person's vehicles, expenses, odometer, trips, insurance, financing,
reminders and preferences. Photo files are not in the ZIP: each photo is re-linked only when its
storage account is reconnected before the restore (step 3), and otherwise stays unlinked, with
its file still in that storage. These do not move:
- other people's accounts;
- sign-in sessions, roles and server settings;
- sign-up invites;
- storage-provider connections and AI provider settings, which each person sets up again;
- shares on someone else's vehicle (re-invite people once they have signed in).

Keep the SQLite file until each restore is checked.

CI runs this move on every change. The optional **Postgres boot and SQLite move** job seeds an
account on SQLite and exports its ZIP. It then boots on a Postgres service container, restores
the ZIP with Replace everything, boots again, and checks that every table in the backup has the
same row count on Postgres. The seeded account has no photos, so the job doesn't cover re-linking
photos.

Moving back from Postgres to SQLite works the same way, one account at a time.

## Community stats

With `COMMUNITY_STATS=local`, which is the default, a background job runs once a day. At most once every 30 days it turns the data of users who opted in into a new release of anonymous group averages and stores them in the `community_stats` table, where opted-in users can compare their own vehicles against them. Nothing leaves the server and no outbound request is made, unless an admin turns on [sharing with a community collector](#sharing-with-a-community-collector).

- **What it reads:** for opted-in owners only:
  - the vehicle's catalogue model (the one the owner picked or confirmed), model year, powertrain, kind (car, motorcycle, van and so on) and units. Running-cost and maintenance groups are split by kind, so a motorcycle is only compared with motorcycles;
  - the owner's currency and region;
  - the last 12 months of fuel and maintenance expenses (amount, date, fuel type, volume, odometer and the missed-fill-up flag);
  - the insurance premiums whose term overlaps those 12 months, with each term's start and end date, so a premium counts only for the part of its term inside the window;
  - the odometer readings in that window;
  - the date of each vehicle's earliest record, used to check it was owned for the whole window.

  Dates and odometer readings are used only to pick the window, check ownership and measure the distance driven. It never reads VINs, plates, nicknames, notes, descriptions, photos, locations, or purchase and financing details.
- **What it stores:** for each group, a noisy owner count rounded down to a multiple of 5 and one noisy average, and only for groups whose noisy count reaches `COMMUNITY_STATS_MIN_GROUP` (30 by default). The count and the sum behind the average each get Laplace noise. Together that is a formal guarantee of ε = 1 and a small δ per group per release against one person joining, leaving or changing their values. It also covers whether a group appears at all, which the earlier mean-only noise did not. The maths is in `docs/architecture.md`. Published figures change only at a release, at most once every 30 days. Between releases the daily run changes no number: new records, new opt-ins and band or budget changes all wait for the next release. The key that makes the noise repeatable lives in `community_noise_keys` and, like the stats, is never backed up. No medians or ranges are published. No user ids are stored. Each published group keeps keyed tags of its owners in `community_release_members`, only so the daily run can withdraw it when one of them leaves.
- **What users see:** an average is shown only when its noise scale is at most 25% of the average itself. Smaller groups show "Not enough owners yet for a reliable average" instead of a number. With today's bands that means about 180 owners for a running cost of 9 cents/km, 270 for maintenance of 600 a year and 135 for insurance of 1,200 a year. Groups with lower averages need more owners.
- **Fuel-efficiency bounds:** efficiency is compared per model, model year and powertrain. Petrol, diesel and electric cars that have a US EPA combined rating in `backend/src/api/community/fuel-economy-ratings.json` (public-domain data from fueleconomy.gov, about 440 of the catalogue's models) use a band from 80% of the lowest rated version to 120% of the highest, so a 2019 Honda Civic uses 8.5–18.4 km/L. A rated model usually shows its average as soon as its group is published. Hybrids, and any model or year without a rating, use the wide 2–60 km/L band (1.5–13 km/kWh for electric cars) and need about 40 owners at 12 km/L. Hybrids stay on the wide band because a plug-in hybrid that is charged often logs far more kilometres per litre than any rating. A figure outside a rated band is left out of that group. Two known cases: a version sold outside the US that is much more efficient than any US one, such as a European diesel, and an electric car that averages under 80% of its rating, for example over a cold winter. To refresh the ratings, download `vehicles.csv.zip` from fueleconomy.gov, unzip it, and run `bun src/api/community/fuel-economy-import.ts <path/to/vehicles.csv> src/api/community/fuel-economy-ratings.json <YYYY-MM-DD>` from `backend/`.
- **What you see as an admin:** one info line per run, with counts only, for example `community stats refreshed: 7 buckets published, 31 below the threshold, 18 opted-in owners, 412 ms` for a release and `community stats kept until the next release: 1 buckets withdrawn` between releases. A run that takes over 30 s adds a warning with its duration. A failed run logs an error naming only the underlying cause (for example `SQLiteError: database is locked`), never the query or its values. There's no admin UI listing who opted in. As with any other column, you can query `user_preferences.community_stats_opt_in` in the database directly.
- **Backups:** `community_stats`, `community_refreshes` (the time of the last release), `community_noise_keys` (the key that keeps the noise stable) and `community_release_members` (the owner tags of each published group) are left out of backups and the Sheets mirror. They are derived, cover the whole server and are rebuilt at each release, and restoring them on another server would bring in another server's population. Restoring a backup never turns a user's opt-in on: a backup that holds preferences restores them with opt-in off, because consent belongs to a person on a server and doesn't travel in a backup file.
- **Who sees comparisons:** only users whose opt-in came before the last release, so their data has already been through the job. This holds even when that release published no groups, in which case they see "not enough owners yet". Until then they see a short note that figures are updated about once a month.
- **Opting out:** a user who turns it off stops seeing comparisons at once and is left out from the next daily run: every group they were in is withdrawn then, and comes back without them at the next release. Deleting an account does the same. Setting `COMMUNITY_STATS=off` stops the job and stops serving comparisons. Rows already in `community_stats` stay in the table until a later release replaces them.

### Sharing with a community collector

A community collector combines the published groups of many VROOM servers into one set of figures from all servers. It is a separate service ([vroom-community](https://github.com/OnlyOneByte/vroom-community)); VROOM ships with no collector address, so nothing is shared until an admin sets one.

- **Turning it on:** under **Features** on **More → Admin → Server settings**, enter the collector's address (an `https://` origin such as `https://stats.example.org`, with no path) and turn on **Share with a community collector** (API: `PUT /api/v1/admin/server-settings` with `communityCollectorUrl` and `communityCollector: true`). Community stats must be on. The address goes through the same outbound checks as provider addresses, using the permissions of the person who saved it, both when it is saved and on every request: private network addresses only for someone with private network access and only as the private network list allows, and never cloud metadata addresses. Each change is in the audit log.
- **What it sends:** once a week, at a random time, the groups this server already publishes locally (bucket key, unit, published count and average, only for groups at least as large as this server publishes and never under 10), this server's VROOM version and a band for the number of opted-in owners (`1-9`, `10-49`, `50-249`, `250-999` or `1000+`). Only opted-in owners count, exactly as for the local figures. When no group is left to share, the next upload is an empty list, so the collector stops counting the earlier one. It never sends user ids, vehicle ids, raw records or anything else from the database.
- **How it identifies itself:** with an anonymous Ed25519 key the server generates for that collector. Every write is signed (HTTP Message Signatures, RFC 9421), and registering the key once costs a few seconds of proof of work. The server refuses a challenge that asks for much more, waits longer after each failed attempt (up to 3 days), and stops a proof of work at once when sharing is turned off. The key, the last signature counter and the cached figures live in `community_collector`, which is left out of backups and the Sheets mirror: restoring it on another server would let that server speak for this one.
- **What it receives:** the collector's daily stats file, fetched at most once a day with `If-None-Match`. Entries with fewer than 3 servers or an implausible average are left out, and the file stops being shown once it is more than 3 days old. Opted-in users then see an "All servers" figure under each comparison that has one, in their own units.
- **Turning it off:** turning the switch off, changing the address or turning community stats off sends the collector a signed request to delete this server's data at once, then forgets the cached figures. If the collector can't be reached or doesn't confirm, the server keeps only the old key and address and asks again on each hourly check until the collector confirms. After 8 weeks, the collector's retention period, the server stops asking and forgets the old key, since the collector has dropped that data by then.
- **What you see as an admin:** the Health page lists the community collector job, and the log has one line per change of state (`Community collector check finished {"status":"shared"}` and similar), with no figures, keys or addresses.

## Maintenance

```bash
docker compose ps
docker compose logs -f backend
docker stats vroom-backend vroom-frontend
curl http://localhost:3001/health
```

`/health` answers `200` with `"status": "ok"` when the backend can query its database, and `503`
with `"status": "unavailable"` when it can't, so the container healthcheck and any uptime monitor
see a broken database as down.

### Updates

The example compose file pins a release, so first change both `image:` tags in
`docker-compose.yml` to the new version from the
[releases page](https://github.com/OnlyOneByte/VROOM/releases), read its notes, and take a
backup. Then:

```bash
docker compose pull
docker compose up -d
docker image prune -af --filter "until=168h"
```

Only containers whose image actually changed are recreated. To take every release
automatically instead, switch both tags to `latest` and run that from cron in the directory
holding your `docker-compose.yml` and `.env`:

```bash
0 * * * * cd /path/to/vroom && docker compose pull -q && docker compose up -d --remove-orphans && docker image prune -af --filter "until=168h"
```

The Portainer stack bundles Tugtainer, which does the same hourly for labelled containers.
It runs on a network of its own (`tugtainer-network`), apart from the backend, frontend and tunnel,
and keeps its outbound access for image pulls.

Run one backend instance per database while you upgrade: stop the old backend before the new one
starts, and never run two side by side or as a rolling upgrade, because each would run its scheduled
Google Sheets syncs against the same database and those can collide. `docker compose up -d` already
stops the old container before it starts the new one; with
[several backend instances](#several-backend-instances), stop all of them, then start one.

#### Upgrading to 0.1.0

- **The backend port is published on `127.0.0.1` only.** A browser that called the backend at
  `<server-ip>:3001` with no proxy in front stops working. Put a reverse proxy or the tunnel in
  front, or delete the `127.0.0.1:` prefix in your copy of the compose file (see the note under
  [Quick Start](#quick-start)).

#### Upgrading to 0.2.0

- **Assistant questions about a shared car are off by default.** From 0.2.0, a member
  a car is shared with (Editor, Viewer, or any custom vehicle role) can no longer ask the
  assistant about that car until its owner allows it for them: Share → Permissions for that
  person → Assistant → Allow. Co-owners keep it, and an owner's existing per-person Allow or
  Deny for the assistant stays as it was. Members still ask about their own cars as before.
- **Private network targets follow the admin role.** With `ADMIN_EMAILS` set, only an account
  that holds the admin role may point a provider at a private network address. If your server
  has no admin yet, the listed account becomes admin the next time it signs in; until then its
  LAN providers are refused, and the storage card and the backup status say so. Sign out and sign
  in again as the listed account to restore them.
- **Turned-off accounts are refused everywhere.** An account an admin has turned off can no
  longer use its existing sessions, sign in, or use its calendar feed link.
- **nginx needs the new restore blocks.** Copy the restore locations from
  [Reverse Proxy + SSL](#reverse-proxy--ssl): the single-request restore path now allows 1075 MB
  (was 50 MB) and keeps its 11 minute read timeout, and two new blocks cover a restore uploaded in
  parts (51 MB per part, and an 11 minute read timeout for starting it). Without them a backup
  over 50 MB fails at the proxy with a 413. Caddy and the tunnel need no change.
- **New optional settings.** `RATE_LIMIT_STORE_URL` and `RATE_LIMIT_STORE_PREFIX` share rate limits
  and `Idempotency-Key` replays through Redis or Valkey when you run more than one backend
  instance; `BACKUP_MAX_PHOTO_MB`, `SHAREE_PHOTO_CAP_MB`, `SHARE_INVITES_PER_HOUR` and
  `SHARE_OPEN_INVITES_PER_VEHICLE` are listed in `.env.example`. Leaving them unset keeps the
  defaults.
- **`BLOCK_PRIVATE_PROVIDER_ENDPOINTS` reads more values as on.** 0.1.0 turned it on only for
  `1` or `true`; now any value other than empty, `0`, `false`, `no` or `off` (any case) turns it
  on. If you set it to something like `yes` or `on` and expected it to stay off, unset it.
- **The example compose file changed beyond its image tags.** It passes `TRUSTED_PROXY_IPS` and
  `TRUSTED_CLIENT_IP_HEADER` through, gives the tunnel a fixed address, pins `vroom-network` to
  `172.30.0.0/24` and drops the Portainer labels. If you replace your copy with the new file, run
  `docker compose down` before `docker compose up -d` so the network is recreated with the new
  subnet. Leave out `-v`, which would delete the data volume; the app is down until `up -d`
  finishes. If that subnet clashes with another network ("Pool overlaps"), follow the note in the
  file. Because the new file passes `TRUSTED_PROXY_IPS` and `TRUSTED_CLIENT_IP_HEADER` to the
  backend, check that any values already in `.env` name the new addresses: `172.30.0.10` for the
  tunnel, or `172.30.0.1` for a proxy on the host (see
  [Reverse Proxy + SSL](#reverse-proxy--ssl)). Keeping your old file and changing only the tags
  also works; it still trusts no proxy unless you add those two lines.
- **Server settings moved to More → Admin.** `/settings/server` redirects to `/admin/settings`.
- **Three unused API routes are gone:** `GET /api/v1/analytics/year-end`,
  `GET /api/v1/photos?entityType=…` and `GET /api/v1/shares/granted`. Only scripts of your own
  that called them are affected.
- **Startup migrations run once.** The first start applies this release's database migrations;
  take a backup first, as for any upgrade.

#### Upgrading from 0.2.0

- **Loans can use daily simple interest.** A new loan defaults to daily interest counted from
  its funding date, and asks for the first payment due date. Existing loans stay on monthly
  interest, so their balances and payments do not change; switch one in its edit form if your
  lender charges daily. The API still treats a loan saved without `interestMethod` as monthly.
- **The backend healthcheck now actually detects a down backend.** The image and both example
  stacks ran it as `bun run -e`, which only printed usage and passed, so the backend always
  showed healthy and `depends_on: condition: service_healthy` never waited for it. It now runs
  `bun -e`, so `depends_on: service_healthy` waits for real. If you copied the `healthcheck:`
  block into your own compose file, change `"run", "-e"` to `"-e"` there too.
- **Insurance terms can show a premium check.** Premiums for terms priced by the month and
  saved from UTC+13 or UTC+14 before this release could be one month too high. When the
  premium the owner has stored is higher than VROOM calculates from the term's dates and rate
  in the zone the term is opened from, and every car on the term is one of the owner's active
  cars, the term card shows both amounts and an "Edit term" button that opens the normal edit
  form. The check only reads; nothing changes until the owner edits the term and saves a new
  premium. A term doesn't record the zone it was saved from, so a correct term saved west of the
  date line can be flagged too, which is why the notice says the premium could be too high.
  Saving a new premium replaces the term's premium expenses, including their receipts and payer
  assignments, and the notice says so.
- **Postgres can run up to four connections per backend process, as an experimental opt-in.** The
  default stays `DATABASE_POOL_SIZE=1`, so an unchanged install keeps one connection. Setting
  `DATABASE_POOL_SIZE` from 2 to 4, the range to try, lets requests run their transactions in
  parallel; most overlapping edits wait for each other or get a conflict.
  Every pool size above 1 stays experimental until a separate follow-up changes the default.
  Keep instances × pool size under the server's `max_connections`. On any pool size, a database
  call that finds every connection busy logs a warning after 1 second and gets a 503, which the
  client can retry, after 15 seconds. SQLite servers are not affected.

### Rotating the encryption key

`PROVIDER_ENCRYPTION_KEYS` holds a comma-separated list of `id=hex` keys. The first one
encrypts every new secret; the others are only used to read older ones. A lone
`PROVIDER_ENCRYPTION_KEY` counts as the key with the id `default`. When both are set and the
list already names `default`, the list wins and `PROVIDER_ENCRYPTION_KEY` is ignored.

1. Generate a new key: `openssl rand -hex 32`.
2. Put it first and keep the old one, then restart the backend:
   `PROVIDER_ENCRYPTION_KEYS=k2=<new key>,default=<old key>` (or keep `PROVIDER_ENCRYPTION_KEY`
   set to the old key; it is read as `default`). The example stacks list the backend's
   environment explicitly, so add `PROVIDER_ENCRYPTION_KEYS` to the backend's `environment:`
   block there too.
3. Re-encrypt every stored secret under the new key:
   - in the container: `docker compose exec backend bun dist/scripts/rotate-provider-keys.js`
     (on Portainer, open the backend container's console and run
     `bun dist/scripts/rotate-provider-keys.js`)
   - from a checkout, in `backend/`: `bun run providers:rotate-key`. Use a checkout of the
     version the server runs: on Postgres the script opens the database the way the server does,
     including its startup migrations, so a newer checkout would migrate the database under the
     running server.

   It works in batches of 100 rows, one transaction each, and prints how many rows it
   re-encrypted, how many were already on the current key and how many had no secret. It exits
   non-zero and lists the ids of any row no configured key can read; those rows are left
   unchanged.
4. Once it reports no unreadable rows, remove the old key from both variables
   (`PROVIDER_ENCRYPTION_KEYS` and `PROVIDER_ENCRYPTION_KEY`) and restart. Back up the new key,
   apart from the database backups.

Secrets stored before key ids existed are read only with the key whose id is `default`, so
the old key must keep that id in the list (`default=<old key>`), not a new one like `k1`.
Running the command with a single key upgrades them in place, but that old format stays
readable for as long as a `default` key is configured. Rotating to a new key id and then
removing `default` turns it off.

## Hosting Platforms

| Platform | Cost | Notes |
|---|---|---|
| Home lab / Raspberry Pi 4 | free | Full control; pair with Cloudflare Tunnel to skip networking |
| VPS (DigitalOcean, Linode, Vultr, Hetzner) | $5–10/mo | Simplest remote option |
| [Oracle Cloud Free Tier](oci/README.md) | free | ARM VM up to 4 OCPU / 24GB RAM — [full guide](oci/README.md) |
| Synology / QNAP NAS | free | Docker via Package Center |

## Who can join

An admin chooses who can create an account. The setting lives in More → Admin → Server settings (`/admin/settings`), shown to admins only (API: `/api/v1/admin/signup`). `SIGNUP_MODE` and `SIGNUP_ALLOWED_DOMAINS` override it and lock it.

| Mode | A new sign-in creates an account when |
|---|---|
| Open | always |
| Approval | always, but the account waits: it can sign in and sign out, and every other request answers 403 `ACCOUNT_PENDING` until an admin approves it. Rejecting deletes it |
| Invite only | the email has an open server invite, or a pending vehicle-share invite from an active account that hasn't expired |
| Closed | never |

- **The first account** on an empty server always becomes admin, in any mode, and the server starts in **invite only**. With `ADMIN_EMAILS` set, only a listed email becomes that first admin; anyone else is held to the mode.
- **A SQLite server that already had accounts before sign-up modes existed** keeps **open** sign-up (the migration that adds sign-up modes sets it only for such a database). Every other server, including any on Postgres, starts in **invite only**. On a server that keeps open sign-up, at the first startup after the upgrade its oldest account that is neither disabled nor waiting becomes admin. With `ADMIN_EMAILS` set, startup assigns no one: the first listed account to sign in with that verified email becomes admin. This happens once: a server whose admin is later removed gets no new one by itself.
- **Allowed email domains:** when the list is set, only those exact domains can sign up, so `example.com` doesn't admit `sub.example.com`. A server invite from an admin still admits any email; a vehicle-share invite doesn't.
- **Server invites:** an admin invites an email for 1 to 90 days, 7 by default. An invite works once, matches the email exactly (lower-cased), and can be revoked while it is open. A closed server refuses invites too.
- **A refused sign-in** creates no account and returns to the sign-in page with `auth_error=signup_closed`, `signup_invite_required` or `signup_domain_not_allowed`.
- **Private provider targets** don't depend on the mode: with `PRIVATE_PROVIDER_ENDPOINTS` empty they are refused once a second account exists. Set `ADMIN_EMAILS` to keep them for admins.

## Turning accounts off

Anyone whose role holds `server.users.manage` (admins, by default) can turn an account off and back on (API: `POST /api/v1/admin/users/:id/disable` and `/enable`), and can sign an account out on every device without turning it off (`POST /api/v1/admin/users/:id/sessions/end`; it can sign in again straight away). `GET /api/v1/admin/users` lists accounts with their server role, status, sign-in methods, when they were created and last seen, how many sessions they have, and how many vehicles they own, vehicles shared with them and expenses they have; it shows nothing else from them. Only someone who can manage roles can turn off or sign out an account that can manage roles.

- **Turning an account off** signs it out everywhere, removes its notification subscriptions and pauses its calendar links until it is turned back on. It can't sign in again until it is turned back on. Its data is kept, and people its vehicles are shared with can still see them.
- **Limits:** you can't turn off your own account or the demo account. Only someone who can manage roles can turn off an account that can manage roles, and the server always keeps at least one.
- **Turning it back on** lets it sign in again. The account sees both changes in its recent activity, and both are in the audit log.
- **Signing an account out everywhere** ends its sessions but leaves it on, so it can sign in again at once. The account sees it in its recent activity and it is in the audit log, both with the number of sessions that were still live. When it had no live sessions, nothing is recorded.
- **In the app**, these are on **More → Admin → Users** (`/admin/users`): search and filter accounts, approve or reject waiting ones, and open **Manage** to make an account admin or remove it, turn it off or on, or sign it out everywhere. Server roles are on the **Roles** tab and sign-up settings on **Server settings** (`/admin/settings`; the old `/settings/server` link goes there).

## Deleting accounts

Anyone whose role holds `server.users.delete` (admins, by default) can delete another account from its **Manage** sheet (API: `POST /api/v1/admin/users/:id/deletion` with `{ "confirm": "<the account's email>" }`). It follows the same lifecycle as deleting your own account: the account is signed out everywhere at once, and it and everything it owns are deleted after 7 days. Signing in before then cancels the deletion, so turn the account off first if it must not come back.

- **Shared cars come first.** While a car the account owns still has a share in any state (accepted, invited, declined, revoked or expired) or an open hand-over offer, the deletion is refused with `409` and code `has_shared_cars`, and nothing is scheduled. The account's owner must hand those cars over or delete them first; an admin can't do it for them. `GET /api/v1/admin/users/:id/deletion` shows only counts: how many vehicles, expenses, photos, trips and insurance policies go, and how many cars are still shared. These are the same cars that would stop the purge.
- **Limits:** you can't delete your own account here (use Settings) or the demo account. Only someone who can manage roles can delete an account whose roles let it manage roles, even while that account is turned off, and the server always keeps a full admin. The server first takes the account's own lock (the one a restore and a currency change take), then the role-changes lock, the account's settings, the account's cars and its account row, and only then rereads these, that the caller's session is still live and unexpired and still holds `server.users.delete`, and the shared cars, in the same transaction as the write. The typed email must be the account's own.
- **Recorded:** scheduling the deletion is in the audit log under the admin who did it, written in the same transaction. A refused request writes nothing. The purge adds its own row when the account is gone.

## Recovering admin access

If no one can manage the server any more (every admin is turned off, or there is no admin), run the recovery command on the host. It needs direct access to the database and has no web route.

- in the container: `docker compose exec backend bun dist/scripts/recover-admin.js --email you@example.com`
- from a checkout, in `backend/`: `bun run admin:recover --email you@example.com`

It finds the account that uses that email (case doesn't matter), turns it back on, approves it if it was waiting, makes it an admin and removes any server permission denials set on it. It changes no other account. It prints what it changed and records the recovery in the audit log. It refuses an email no account uses and the demo account, and exits with an error then. The account signs in as usual afterwards.

The command applies any pending database migrations first, as the server does at startup, so run it from the same version as the server: the container image, or a checkout of the same release.

## Audit log

Admin actions are recorded in an audit log. Anyone whose role holds `server.audit.read` (admins, by default) can read it (API: `GET /api/v1/admin/audit`, newest first, 50 per page). The log records:

- changes to sign-up settings;
- invites created and revoked;
- waiting accounts approved and rejected;
- accounts turned off and back on, and accounts signed out everywhere;
- server roles created, deleted or given different permissions;
- server roles and server permission overrides assigned, set and removed;
- the first admin being chosen;
- an admin recovered from the host (shown as "recovery").

Each row has the time, who acted (or "system"), what they did and to whom. It never holds email addresses, network addresses or tokens.

In the app it is on **More → Admin → Audit log** (`/admin/audit`), with filters for what happened, who did it (shown to those who can also see accounts) and a last day. The API takes the same filters as `action`, `actor` (an account id) and `until` (a Unix time in seconds), and names the role acted on. The current display names of who acted and of the account acted on are included only for readers who can also see accounts (`server.users.read`), since a display name can be an email address when a sign-in provider sends no name.

Rows are append-only: the app cannot change or remove them, and the database refuses to. They are **kept forever**. If an admin's account is deleted, their rows stay and show no actor. The audit log is not part of anyone's backup, and a restore never writes to it. Role rows written from this version on keep the role's name at the time, so a deleted role is still named.

## Server health

Anyone whose role holds `server.health.read` (admins, by default) can see **More → Admin → Health** (`/admin/health`; API: `GET /api/v1/admin/health`). It shows:

- the version, the database kind (SQLite or PostgreSQL) and how long the server has been running;
- the sign-in apps that are set up;
- the background jobs (reminders, session cleanup, photo sync, community stats, community collector): whether each is on, when it last ran and whether that run worked. These times are kept in memory, so they start empty after a restart;
- connected providers (storage, AI and the like; sign-in links are not counted) as counts by kind, type and status (working or needing attention).

It never shows anyone's data: no names, accounts, provider settings or secrets.

## Settings set by the environment

Anyone whose role holds `server.settings.read` (admins, by default) sees, on **More → Admin → Server settings**, which settings the server's environment sets (API: `GET /api/v1/admin/server-settings`). Each one reads only **Set** / **Not set** or **On** / **Off**, never its value: `PROVIDER_ENCRYPTION_KEY` (or `PROVIDER_ENCRYPTION_KEYS`), `ADMIN_EMAILS`, `SIGNUP_MODE`, `SIGNUP_ALLOWED_DOMAINS`, `FRONTEND_URL`, `TRUSTED_PROXY_IPS`, `DISABLE_RATE_LIMIT`, `DEMO_MODE`, `COMMUNITY_STATS`, `PRIVATE_PROVIDER_ENDPOINTS`, `BLOCK_PRIVATE_PROVIDER_ENDPOINTS`, push notifications (`VAPID_*`), `LOCAL_OCR` and `SERVER_AI`. The rate limiting row says whether rate limiting is in effect: `DISABLE_RATE_LIMIT` switches it off only outside production. A role with `server.settings.read` but not `server.signup.manage` sees this list without the sign-up settings. To change one, edit the environment on the host and restart the server.

### Features you can switch on the page

Community stats and the demo garage can also be switched on or off under **Features** on the same page, by anyone whose role holds `server.settings.write` (admins, by default; API: `PUT /api/v1/admin/server-settings` with `communityStats` (`off` or `local`) and/or `demoGarage` (true or false)). The change takes effect at once and is kept across restarts: turning community stats off stops the daily job and the comparisons, and turning the demo garage on rebuilds it with sample data, or removes the demo account when turned off. Each change is in the audit log. When `COMMUNITY_STATS` or `DEMO_MODE` is set in the environment, that setting is locked on the page and the environment wins. A server where neither was ever switched on the page keeps following the environment defaults. Sharing with a community collector is switched on the same card and has no environment setting; see [Sharing with a community collector](#sharing-with-a-community-collector).

### Private network list on the page

When neither `PRIVATE_PROVIDER_ENDPOINTS` nor `BLOCK_PRIVATE_PROVIDER_ENDPOINTS` is set, anyone whose role holds `server.settings.write` (admins, by default) can save a list of private addresses under **Private network** on the same page (API: `PUT /api/v1/admin/server-settings/private-network` with `entries`, a list, or `null` to follow the environment again). Each entry is checked exactly like a `PRIVATE_PROVIDER_ENDPOINTS` entry, except that `allow` is not accepted: to allow every private target, follow the environment instead. The list can only narrow what the environment allows: where the server would allow every LAN and loopback host, providers may then reach only the listed ones, and where it refuses private targets, it still does. Cloud metadata and link-local addresses stay refused. The change takes effect at once, is kept across restarts and is in the audit log, which records how many entries were saved but not which. Among those who can see server settings, anyone who can save the list or whose role holds `server.private_network.use` sees its entries; the rest see only whether a list is in use. When either variable is set, the list is locked on the page, which names the variable, and the environment wins.

### Server AI provider on the page

With `SERVER_AI` on (the default), anyone whose role holds `server.settings.write` (admins, by default) can offer one of their AI providers as a fallback for the assistant and one for receipt scanning under **Server AI provider** on the same page (API: `PUT /api/v1/admin/server-settings/ai` with `llmProviderId` for the assistant, `visionProviderId` for receipt scanning, either `null` to stop offering it, and `monthlyCap`, from 1 to 100,000, 200 by default). Only the saving admin's own AI providers can be picked, and not disabled ones; a provider that is later disabled or removed is no longer offered. The change is kept across restarts and is in the audit log, which records whether each one is offered and the quota but not which provider. With `SERVER_AI=off`, no account uses the server's provider and the page can't change it. Each backend process reads `SERVER_AI` at startup, so to turn server AI off through the environment, set `SERVER_AI=off` on every backend instance and restart them all: an instance still running with `SERVER_AI=on` keeps sending requests to the offered provider.

The assistant and receipt scanning each pick a provider on their own, in this order:

1. For a receipt scan, the built-in text reader, when `LOCAL_OCR` is on and the account has chosen it as its receipt scanner.
2. The account's own provider for that capability that isn't disabled: its chosen default, or else its oldest.
3. The server's provider for that capability, while the account is under its monthly quota.
4. For a receipt scan, the built-in text reader, when `LOCAL_OCR` is on.
5. Otherwise 429 `SERVER_AI_LIMIT` when the server offers that capability, or 400 `NO_PROVIDER` with a message to add a provider when it doesn't.

So the server's provider stands in for each capability on its own, but only while the server offers that capability and the account's requests recorded this month are below the monthly quota: an account with its own assistant but no vision provider sends its receipts to the server's vision provider, and the other way round. While `LOCAL_OCR` is on, two receipt scans skip the server's vision provider: an account that has chosen the built-in text reader as its receipt scanner has its receipts read on this server's CPU even under its quota, and an account whose quota is used up has them read by the built-in text reader instead of getting 429, but only when it has no eligible vision provider of its own (one that isn't disabled), since its own provider comes first. With `LOCAL_OCR=off`, an account without a vision provider scans with the server's vision provider while the server offers one and the quota lasts, gets 429 `SERVER_AI_LIMIT` once the quota is used up, and gets 400 `NO_PROVIDER` when the server offers no vision provider. Receipts read from Google Photos never use the server's provider.

**What the server's provider receives.** Requests go to the AI service on the admin's key, and that service sees what the accounts send through it: for the assistant, each question with the conversation so far and the results of the tools the assistant runs, which carry the vehicle, expense, fuel, financing, insurance and reminder figures the account can see; for receipt scanning, the receipt image.

**How the quota counts.** Each assistant message and each receipt scan that picks the server's provider counts one request against the account's quota for the calendar month in UTC, shared by both capabilities. It counts when the provider is picked, before the AI service answers, and one assistant message may make several calls to the service while it runs its tools. The quota is a soft limit, not a hard ceiling on requests or on the bill: the count is read before the request is recorded and is recorded in the background, so requests that arrive together can all be admitted on the same count, and a request whose count fails to save is logged and still goes ahead.

**Several backend instances.** Each backend process reads these settings at startup and keeps them in memory. A change applies at once on the instance that saved it; the others keep the provider choice and quota they loaded until they restart, so after removing an offered provider, restart every other instance to stop it being used. The monthly counts are in the database and shared by every instance.

## Calendar links

Each user can create a private calendar link in Settings → Connections, which Google, Apple and Outlook Calendar subscribe to. The link carries a long random secret in its path (`/api/v1/calendar/feed/<secret>.ics`); anyone holding it can read that user's feed until they replace or turn it off. VROOM stores only a hash of the secret and prints the path with the secret replaced by `[redacted]` in its own request log.

The feed covers the next 365 days: every occurrence of each date reminder (at most 60 per reminder, ending at its end date; an overdue one also keeps its due date), every insurance renewal and every loan or lease payment.

**Your reverse proxy logs the full URL**, secret included, unless you filter it. Calendar apps fetch the link from their own servers every few hours, so the access log fills with working links. Filter it out before it is written. These filters replace any run of 40 or more letters, digits, `-`, `_` or `%` in the request URI, so they also catch a link written with percent-escapes (VROOM answers those with 404, but the secret would still be in the log):

- **Caddy:**

  ```caddyfile
  log {
      format filter {
          request>uri regexp [A-Za-z0-9_%-]{40,} [redacted]
      }
  }
  ```

- **nginx** (in the `http` block, then use the format in `access_log`):

  ```nginx
  map $request_uri $vroom_logged_uri {
      "~^(?<pre>[^?]*?)[A-Za-z0-9_%-]{40,}(?<rest>.*)$" "${pre}[redacted]${rest}";
      default $request_uri;
  }
  log_format vroom '$remote_addr - [$time_local] "$request_method $vroom_logged_uri" $status $body_bytes_sent';
  access_log /var/log/nginx/access.log vroom;
  ```

- **Error logs:** both servers can write the request line to their error log (for example on a timeout); keep error logs at a level that omits request URIs, or treat them like the secret itself.
- **Cloudflare Tunnel:** Cloudflare's own request logs (if you enable Logpush) include the path; exclude `/api/v1/calendar/feed/` there or accept that Cloudflare sees the links.

## Rate limits

Every signed-in user has these limits on the routes that cost the server the most CPU or memory, on top of the 1,000 requests per 15 minutes every route shares. Over a limit, the API answers 429 with `Retry-After`.

| Route | Per user |
|---|---|
| Receipt scan (`POST /receipts/parse`) | 30 per 15 minutes, at most 2 at once |
| Receipts from Google Photos (`GET /photos/receipt-drafts`) | 10 per 15 minutes, 1 at once |
| Assistant (`POST /assistant/chat`) | 60 per 15 minutes |
| CSV import (`POST /expenses/import`) | 20 per 15 minutes; the previews the import form sends while you map columns have their own 300 |
| Photo upload | 120 per 15 minutes |
| Provider test (`POST /providers/:id/test`) | 30 per 15 minutes |
| Restore | 10 per 10 minutes |
| Vehicle-share invitations (`POST /shares`, `POST /shares/:id/resend`) | 20 per hour (`SHARE_INVITES_PER_HOUR`), and at most 10 open invitations per vehicle (`SHARE_OPEN_INVITES_PER_VEHICLE`), restores included. The per-vehicle cap answers 429 without `Retry-After`: it clears when an invitation is answered, cancelled or expires |

The server AI provider has a separate monthly quota per account, set by an admin (200 by default; see [Server AI provider on the page](#server-ai-provider-on-the-page)). The assistant and receipt scans share it, and it resets at the start of each calendar month in UTC. Once it is used up, a request gets 429 with code `SERVER_AI_LIMIT` and no `Retry-After` only when the server's provider would otherwise have been picked for the requested capability: the server offers that capability, the account has no provider of its own for it, and, for a receipt scan, the built-in text reader can't take over (`LOCAL_OCR` off). The answer is 400 `NO_PROVIDER` instead only when nothing can serve the requested capability: the account has no provider of its own for it, the built-in text reader can't take it (it isn't a receipt scan, or `LOCAL_OCR` is off), and the server doesn't offer a provider for it. Unlike the limits above, it is not a short window: it clears when the month turns, or when an admin raises the quota above the requests already recorded this month. An account that adds its own provider for a capability stops using the quota for that capability, but the requests already recorded stay counted. It is a soft limit; how it counts is under [Server AI provider on the page](#server-ai-provider-on-the-page).

A CSV import (not a preview) and a restore are heavy jobs: each user runs one at a time (429 for a second), and the whole server runs at most 2 at once (503 with `Retry-After` over that), which bounds how many large uploads are held at once. The limits are kept in each backend process's memory unless `RATE_LIMIT_STORE_URL` is set (see [Several backend instances](#several-backend-instances)); the "at once" counts always stay per process. A restore sent in one request reads its whole upload into memory, so a backup with photos raises that cost; see [Backups with photos](#backups-with-photos).

### Several backend instances

One backend process keeps its rate-limit counts and its `Idempotency-Key` replays (kept 24 hours) in memory, so behind a load balancer each instance would count on its own and a retried request could run twice on another instance. Set `RATE_LIMIT_STORE_URL` on every instance to the same Redis or Valkey server to share both. Each hit is counted by one Lua script, so counts stay exact under load. The backend uses Bun's built-in Redis client, so there is no extra package to install, and a server without the setting runs exactly as before.

- **Keep it private.** The store holds cached API responses, so treat it like the database: reachable only on the backend's private network (no published port, or one bound to `127.0.0.1`), with a password (`redis://:password@host:6379`) and TLS (`rediss://`) when it is on another host. Keys start with `RATE_LIMIT_STORE_PREFIX` (`vroom:` by default); deployments that share one Redis need different prefixes.
- **Special characters in the password** must be percent-encoded (`/` as `%2F`, `@` as `%40`); a URL that does not parse stops the backend at startup without printing it.
- **When it stops answering**, the call that notices waits at most 500 ms, then the instance enforces the same limits from its own memory, leaves the store alone for 5 seconds before trying it again, and logs one warning a minute until the store answers, when it switches back by itself. During that time limits are per instance again and a retry that lands on another instance can run twice; nobody is locked out.
- The "at once" limits on heavy jobs stay per instance.
- **On Postgres, checks before a save hold across instances.** A write that checks something first, such as the currency's money scale or a car's trip and odometer order, locks the rows it checks before it saves. A second instance then waits for it instead of saving at the same time. On SQLite there is one backend process with one writer, so it needs no row locks.

### Backups with photos

A backup made with **Include photos** carries the photo files, up to `BACKUP_MAX_PHOTO_MB` (1024 MB by default), and its restore upload may be that much larger than a data-only one.

- **Upload size:** the backend accepts a restore upload of up to 50 MB plus `BACKUP_MAX_PHOTO_MB`, plus 1 MB for the form around the file (1075 MB by default). Each part of an upload in parts may be up to 50 MB (below). Every other route keeps its 10 MB limit, including uploads sent without a `Content-Length`. A restore over the limit gets a 413 with code `BACKUP_TOO_LARGE` and a message naming the limit and the setting, and the restore page says to use a backup made without photos or to raise `BACKUP_MAX_PHOTO_MB`. Bun's own request cap is set to the largest backup any VROOM server can make (50 MB plus the 3072 MB maximum), so the app, not Bun, answers a too-large backup.
- **Upload in parts:** the restore page sends any backup file over 50 MB as parts of up to 50 MB each, so no single request is larger than a proxy like Cloudflare allows, and shows how much has been uploaded. It uploads once for the preview and restores from that same upload; if the upload has expired by then, it sends the file again. The client starts an upload with the backup's size (`POST /api/v1/sync/restore/uploads`), sends the parts in order (`PUT .../uploads/<id>/parts/<n>`, starting at 0), then restores from it (`POST .../uploads/<id>/restore` with `{"mode": ...}`). The rules:
  - The size given at the start is capped at the restore budget, and parts can't add up to more than it.
  - A part out of order or sent twice is refused with 409, naming the next part.
  - An upload belongs to the user who started it. Anyone else gets 404.
  - A user keeps at most two uploads; starting a third drops the oldest, unless the oldest is in use (409). The server holds at most four at once (twice the heavy-job limit) and answers 503 `SERVER_BUSY` with `retryAfter` in the response past that.
  - An upload is removed 30 minutes after its last part or restore, or 2 hours after it started (once it's no longer in use), after a restore that isn't a preview, or when it's cancelled (`DELETE .../uploads/<id>`). A preview keeps the upload, so the real restore doesn't send it again. `expiresInSeconds` in each answer gives whichever limit comes first, including the 2-minute one below while nothing has arrived.
  - An upload that has received nothing and has had no activity for 2 minutes is removed too, so a start the client gave up on doesn't wait out the 30 minutes.
  - Cancelling an upload that's in use (a part arriving, or a restore reading it) is accepted: the upload is gone at once for any later call and stops counting against the limits, and its file is removed when that use ends, so its disk is in use until then. Cancelling doesn't stop a restore that is already running: a merge or replace in progress still finishes.
  - On a slow connection, the 2-hour limit sets the speed a full upload needs: at the default budget (about 1074 MB), that's about 150 KB/s on average. A slower link can still restore a smaller backup, or one made without photos.
  - Uploads are kept in memory per backend process, like the other job limits, and their files are removed at the next start after a crash.
- **Restoring as a job:** a restore request (`POST /api/v1/sync/restore/from-backup`, `.../from-provider` or `.../uploads/<id>/restore`) sent with `Prefer: respond-async` answers `202` at once with `{ jobId, state: "running", phase }`. The restore goes on in the backend, and `GET /api/v1/sync/restore/jobs/<jobId>` reports it.
  - While it runs, `state` is `running`, and `phase` is `downloading`, `reading`, `restoring` or `photos`.
  - When it ends, `state` is `done` with the same `result` the request would have answered, or `failed` with the same `error` (status, code and message).
  - A job belongs to the user who started it. Anyone else gets 404.
  - A finished job is kept for 24 hours, as long as a repeated `Idempotency-Key` is answered from cache, and the last five per user. A repeat of a key that started a job must also ask for `respond-async`, in any letter case; a repeat without it is refused with 422 instead of getting a job back. A key that got a direct answer replays that answer whatever `Prefer` the repeat sends. Jobs live in memory per backend process, so after a restart the page reports that it lost track of the restore.
  - A running job keeps its place in the heavy-job limits (one per user, two per server) until it ends.
  - Without the header, the request waits and answers with the result, as before.
- **Memory:** a restore holds the backup in memory. One fetched from a storage provider takes about twice its size while it is read. A single-request upload takes more while it is received and parsed: the backend's memory rose by 2.9 to 3.8 times the upload in three runs with a 135 MB backup. At the default budget, plan for about 4 GB for one full-size photo backup uploaded that way, and about 8 GB for two at once, or lower `BACKUP_MAX_PHOTO_MB`. An upload in parts is written to disk as it arrives, and the restore reads that file through a memory map: with the same 135 MB backup, memory rose by 1.5 to 1.6 times its size, and about one of those times is the mapped file, which the system can drop under pressure.
- **Disk:** the export is written to the temp directory before it is sent, and a restore stages its photo files there until they are uploaded, so keep free space for the largest photo backup. An upload in parts also needs the backup's size in the temp directory until it is removed, up to four uploads at once; after a restore the space is freed once the backend releases its memory map of the file. A reverse proxy may also buffer the upload to disk.
- **Proxy limits:** the nginx example allows 1075 MB on the single-request restore path, which is 50 MB plus the default budget plus 1 MB for the form, and 51 MB on each part of an upload in parts, 1 MB above the 50 MB part the backend accepts. Raise `client_max_body_size` on the single-request path with `BACKUP_MAX_PHOTO_MB`. A proxy that refuses a large upload (Cloudflare's free plan stops at 100 MB) answers with its own 413; the restore page then says the file is too large to upload.
- **Automatic backups:** a storage provider set to **Include photos** gets photos in each automatic backup, up to `BACKUP_MAX_PHOTO_MB`. That backup is written to a temp file, like a download, then uploaded from that file (8 MB parts to S3 and Google Drive, one streamed request to WebDAV), so a run holds only a few MB of it in memory whatever its size; it needs temp disk space for one photo backup per user backing up at once, removed when the run ends; folders left by a crash are removed at the next start. That cleanup assumes one backend per temp directory: give each backend its own `TMPDIR` if you run more than one on a host. With `BACKUP_MAX_PHOTO_MB=0`, the Include photos settings are hidden and backups carry data only.

Limits that apply before sign-in (sign-in itself, calendar feeds, and the global limit for requests without a session) key on the client's address. An IPv6 client is keyed on its /64 network, because one client usually holds a whole /64; an IPv4-mapped IPv6 address counts as its IPv4 address.

Receipt scans with the built-in text reader run on the server's CPU. On a public server, `LOCAL_OCR=off` turns the reader off, so every user scans with a vision provider of their own, or with the server's vision provider, when one is offered, while their monthly quota lasts.

## Public instance

What changes when people other than you can reach and sign in to the server, whether it's a VPS
or a home server you share:

- **Reach:** Cloudflare Tunnel with no published ports, or a VPS where only 443 is open, and only
  to Cloudflare's published ranges. Never forward 3000 or 3001 directly.
- **Who can sign in:** set sign-up to invite only, approval or closed in Admin → Server settings, or
  with `SIGNUP_MODE` (see [Who can join](#who-can-join)). A new server starts in invite only, but
  one upgraded from an earlier version keeps open sign-up.
- **Environment:**
  - `TRUSTED_PROXY_IPS` (and `TRUSTED_CLIENT_IP_HEADER` behind Cloudflare), from the table in
    [Reverse Proxy + SSL](#reverse-proxy--ssl);
  - `ADMIN_EMAILS` with your own sign-in email. On a server other people can reach, set it
    before anyone else signs up: without it, the first account to sign up becomes admin. It
    also keeps private network targets for the admin alone;
  - `LOCAL_OCR=off` on a small server, so receipt scans don't compete for its CPU;
  - no server AI provider, or `SERVER_AI=off`, unless you mean to pay for other people's AI
    requests and send their questions, figures and receipts to your AI service: the quota per
    account is soft (see [Server AI provider on the page](#server-ai-provider-on-the-page));
  - `DEMO_MODE` unset unless you want a public demo.
- **Logs:** give Docker's log driver a cap, or the request log fills the disk:

  ```yaml
  logging:
    driver: json-file
    options: { max-size: "10m", max-file: "5" }
  ```

  under each service, and filter calendar links out of any proxy log
  ([Calendar links](#calendar-links)).
- **Uptime:** point an external monitor (UptimeRobot, Better Stack, or Cloudflare's health checks)
  at `https://yourdomain/` and at `/health` through a tunnel route only you can reach. `/health`
  turns `503` when the database is unusable.
- **Upgrades:** pin an exact image tag (`X.Y.Z`, such as `0.1.0`) instead of `latest` with an hourly cron.
  Migrations run at start and can't be undone, so take a backup (or check Litestream is current)
  before each upgrade, then `docker compose pull && docker compose up -d`.
- **Backups:** [Litestream](#continuous-backups-with-litestream) for the database, a monthly
  [restore drill](#restore-drill), and `PROVIDER_ENCRYPTION_KEY` stored apart from the backups.
- **First drill, once, on the real host:** run the [restore drill](#restore-drill) before anyone
  else signs in. It runs both containers as your own user (`--user`), and this is what proves your
  host's file permissions let the backend open a restored file; it hasn't been tested on every
  host. The first time, paste the lines one at a time:
  - a failed restore (the first `docker run`) prints its error in the terminal;
  - if `/health` doesn't answer `200`, read the drill backend's log at the path the drill prints
    (`drill backend log: ...`). A permissions error there usually means the drill directory or its
    files aren't owned by the user you ran it as. On SELinux hosts (Fedora, RHEL), add `:Z` to
    each `-v` mount (`:ro,Z` on the `litestream.yml` one). Remove the log once you've read it;
  - if the drill warns that it left its directory in place, remove the container it names with
    `docker rm -f`, then that directory with `rm -rf`.
- **Legal pages:** fill in `frontend/src/routes/privacypolicy` and `termsofservice` with who runs
  the server, how to reach you, what is stored and for how long, the services involved (your host,
  Cloudflare, your backup bucket, the sign-in providers) and the community stats opt-in. Google's
  OAuth verification asks for both pages.

## Security Checklist

- [ ] HTTPS in front of the app — the production session cookie is `Secure`, so login fails without it
- [ ] `PROVIDER_ENCRYPTION_KEY` randomly generated (`openssl rand -hex 32`) and stored safely, apart from the database backups
- [ ] `CORS_ORIGINS` listing only your own origins
- [ ] Only 80/443 reachable from the internet (plus 22 for SSH). Behind a proxy or tunnel, drop the `ports:` mappings for 3000/3001 so they stay on the Docker network
- [ ] Bind to 127.0.0.1 when behind a reverse proxy on the same host: publish each port as `"127.0.0.1:3000:3000"` (the example stacks already publish the backend this way, and show the form above the frontend mapping). A bare `"3000:3000"` listens on every interface, and Docker's published ports bypass host firewalls such as ufw
- [ ] `TRUSTED_PROXY_IPS` set when behind a proxy, so rate limits key on real client IPs
- [ ] Sign-up set to invite only, approval or closed on a server reachable from the internet (see [Who can join](#who-can-join))
- [ ] `PRIVATE_PROVIDER_ENDPOINTS` unset (private targets are refused once a second account exists), or listing only the LAN hosts and ports your own providers need: every signed-in user can reach what it allows
- [ ] Images updated
- [ ] Backups configured
- [ ] Reverse proxy access logs filter calendar links (see [Calendar links](#calendar-links))
