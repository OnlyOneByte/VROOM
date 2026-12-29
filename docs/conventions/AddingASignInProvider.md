# Adding a sign-in provider

Sign-in providers are the buttons on the sign-in page. VROOM ships Google, GitHub and
OpenID Connect (OIDC). How much work a new one takes depends on what it speaks:

| The provider | What it takes |
|---|---|
| Speaks OpenID Connect (Authentik, Keycloak, Zitadel, Pocket ID, Authelia and the like) | **No code.** Settings only |
| Several of those at once | **No code.** One id each in `OIDC_PROVIDERS` |
| OAuth without OIDC discovery (GitLab, Discord, …) | **Two production files**: a provider file and one registry entry |

## An OpenID Connect provider: settings only

Register VROOM as a client with your identity provider. Use the authorization-code flow with
PKCE and the scopes `openid profile email`. Register both callbacks:
- `https://<your VROOM>/api/v1/auth/callback/oidc` for sign-in;
- `https://<your VROOM>/api/v1/auth/callback/link/oidc` for linking an account in Settings → Account.

Then set:

```sh
OIDC_ISSUER=https://auth.example.com/application/o/vroom/
OIDC_CLIENT_ID=vroom
OIDC_CLIENT_SECRET=...
OIDC_DISPLAY_NAME=Authentik
OIDC_REDIRECT_URI=https://cars.example.com/api/v1/auth/callback/oidc
```

The issuer is the URL whose `/.well-known/openid-configuration` your identity provider serves:
- **Keycloak:** `https://<host>/realms/<realm>` (`/auth/realms/<realm>` before Keycloak 17)
- **Authentik:** `https://<host>/application/o/<slug>/`
- **Zitadel:** your instance's domain, such as `https://<instance>-<id>.zitadel.cloud` or your
  own host

VROOM reads the discovery document at startup and again on a later sign-in if that fails. It
only signs in accounts whose `email_verified` is true. The full list of settings is in
[deployment.md](../deployment.md).

## Several OpenID Connect providers at once

List an id for each one in `OIDC_PROVIDERS`, then set the same settings with the id in the
name. A dash in the id becomes an underscore:

```sh
OIDC_PROVIDERS=authentik,keycloak
OIDC_AUTHENTIK_ISSUER=https://auth.example.com/application/o/vroom/
OIDC_AUTHENTIK_CLIENT_ID=vroom
OIDC_AUTHENTIK_CLIENT_SECRET=...
OIDC_AUTHENTIK_DISPLAY_NAME=Authentik
OIDC_AUTHENTIK_REDIRECT_URI=https://cars.example.com/api/v1/auth/callback/authentik
OIDC_KEYCLOAK_ISSUER=https://sso.example.com/realms/family
OIDC_KEYCLOAK_CLIENT_ID=vroom
OIDC_KEYCLOAK_CLIENT_SECRET=...
OIDC_KEYCLOAK_DISPLAY_NAME=Family login
OIDC_KEYCLOAK_REDIRECT_URI=https://cars.example.com/api/v1/auth/callback/keycloak
```

- **Callbacks:** each id gets its own, `.../callback/<id>` and `.../callback/link/<id>`. Register
  both with that provider. In production set `OIDC_<ID>_REDIRECT_URI` to your public address:
  the default is `http://localhost:3001/...`, which only works for local development. The link
  callback is derived from it.
- **Turned on and off separately:** each provider is discovered on its own, and one with a
  missing setting is turned off without affecting the others.
- **Accounts stay separate:** they are keyed by provider, issuer and subject, so the same
  person at two providers is two sign-ins.
  - **Signing in with a second provider:** it is refused while that email already has an
    account. The person signs in with the first provider and links the second in Settings → Account.
  - **Who can link:** linking needs the `account.signin.manage` permission, which members and
    admins have.
- **Allowed ids:** lowercase letters, digits and dashes, starting with a letter, at most 31
  characters. Every built-in sign-in id (`google`, `github`, `oidc`, and any provider added to
  `AUTH_PROVIDERS` later) is taken, and so are `demo`, `link` and `provider`. An invalid list
  stops the backend at startup.

## An OAuth provider without OIDC discovery: two production files

| File | What goes in it |
|---|---|
| `backend/src/api/auth/providers/<name>.ts` | `export const <name>App = oauthApp('<PREFIX>', '<id>')` and an `OAuthProviderConfig` |
| `backend/src/api/auth/providers/registry.ts` | One entry in `AUTH_PROVIDERS`: `<id>: authDescriptor(<name>AuthProvider, '<description>', appSetup(<name>App))` |
| *Tests* | An entry in `SUBJECTS` in `auth/__tests__/auth-provider-contracts.test.ts` |

`oauthApp('GITLAB', 'gitlab')` reads `GITLAB_CLIENT_ID`, `GITLAB_CLIENT_SECRET`, and an
optional `GITLAB_REDIRECT_URI` and `GITLAB_LINK_REDIRECT_URI`. The login callback defaults
to `http://localhost:3001/api/v1/auth/callback/gitlab`, for local development, so production
sets `GITLAB_REDIRECT_URI` to its public address. The link callback is derived from it,
`.../callback/link/gitlab`. GitHub (`providers/github.ts`) is the worked example.

The registry entry gives you the rest:
- the sign-in button and the `/login/<id>` and `/callback/<id>` routes;
- account linking in Settings → Account;
- the provider catalog;
- the production startup check. That check refuses to start with no sign-in provider, and its
  message lists `<PREFIX>_CLIENT_ID/SECRET`.

`.env.example` and the deployment examples may name the new settings; the env-var guards
know about `oauthApp`. The frontend shows a generic sign-in icon unless you add a logo to
`frontend/src/lib/constants/auth-providers.ts`.

### Rules the provider must follow

The `OAuthProviderConfig` has three functions: `createAuthorizationURL`,
`validateAuthorizationCode` and `fetchUserInfo`.

- **Return `providerAccountId` as a stable, unique id**, never the email. If the vendor's ids
  are only unique per instance, prefix them with the instance, as OIDC does with
  `issuer|sub`.
- **Only sign in a verified email.** Throw `NoVerifiedEmailError` when the vendor can't vouch
  for the address.
- **Use PKCE** when the vendor supports it, and set `supportsPKCE` to match.
- **Build the client from the app's `redirectUri` and `linkRedirectUri`** for the `login` and
  `link` flows.
- **Give every request to the vendor a timeout** (`IDP_TIMEOUT_MS`).
- **Never log a token, a code or the client secret.**

## Tests

- **Contract subject.** `SUBJECTS` is typed against `AUTH_PROVIDERS`, so a new entry fails
  type-checking until it has a subject. The auth contract
  (`test-helpers/provider-contracts/auth.ts`) then checks:
  - each flow's authorization URL carries state, PKCE when supported, and the right callback;
  - an unverified email is refused.
- **Sign-in over HTTP.** For a new kind of provider, add a test like
  `oidc-login-http.test.ts` against a local fake bound to `127.0.0.1`, such as
  `test-helpers/fake-oidc-issuer.ts`.
