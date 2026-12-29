# Adding a storage provider

A storage provider is where VROOM keeps photos and ZIP backups. Adding one takes **two
production files**: the provider class and its descriptor entry. Everything else comes from
the descriptor:
- the connect form;
- encrypting and redacting the secrets;
- ZIP backups and restore;
- the provider catalog.

The worked example is the WebDAV provider, which covers Nextcloud, ownCloud and most
NAS boxes.

## The files

| File | What goes in it | WebDAV |
|---|---|---|
| `backend/src/api/providers/domains/storage/<name>-provider.ts` | A class that implements `StorageProvider`: `upload`, `uploadFile`, `download`, `delete`, `list`, `healthCheck` and `getExternalUrl`, plus `capabilities` when it can't delete, list or store every file type (it defaults to `FULL_CRUD`) | `webdav-provider.ts` |
| `backend/src/api/providers/domains/storage/registry.ts` | One entry in `STORAGE_PROVIDERS`: label, config schema and fields, secrets, `connect`, `features`, `create` and `identity` | the `webdav` entry |
| *Tests* | The provider's own test, a contract subject, and a local test server if it talks HTTP | `webdav-provider.test.ts`, `fake-webdav-server.ts`, a `webdav` subject in `provider-contracts.test.ts` |
| *Docs* | README and `architecture.md`, where they list the providers | |

The frontend needs no change for a `connect: 'form'` provider. The form is built from the
descriptor's `fields` and `secrets`, and the icon falls back to `DEFAULT_PROVIDER_ICON`. Add a
`PROVIDER_UI` entry in `frontend/src/lib/constants/providers.ts` only for a custom icon, or
for a custom form (every `connect: 'oauth'` provider has one).

## The descriptor

```ts
webdav: {
  capability: 'storage',
  label: 'WebDAV',
  shortLabel: 'WebDAV / Nextcloud',
  description: 'A WebDAV folder: Nextcloud, ownCloud, or a NAS',
  scope: 'user',
  availability: alwaysAvailable,
  config: { schema: webDavConfigSchema, fields: [/* url, username */] },
  secrets: [
    { key: 'password', label: 'Password or app password', required: true, reenterWhenChanged: ['url', 'username'] },
  ],
  connect: 'form',
  create: ({ credentials, config, outbound }) => buildWebDavProvider(credentials, config, outbound),
  features: { photoOnly: false, backupSheets: false, defaultPhotoRootPath: 'photos', defaultFolders: GENERIC_FOLDERS },
  identity: (config) =>
    config.url && config.username
      ? `webdav:${String(config.username)}@${String(config.url)}`
      : null,
},
```

- **Config vs secrets:** `config` is stored as plain JSON and shown in the UI, so it holds
  only what isn't secret. Anything secret goes in `secrets`, which is stored encrypted and
  never returned.
- **Re-entering secrets:** `reenterWhenChanged` makes the user enter the secret again when
  an address field changes. That stops a stored password from being sent to a new server.
- **`features`:** these choose the backup strategy (`photoOnly`, `backupSheets`) and the
  default folders.
- **`identity`:** this lets photo links re-attach to the same account after a restore.

## Rules a provider must follow

- **Send every request through `fetchOutbound`**, with the `outbound` policy the registry
  passes to `create`. Validate the address in the config schema with
  `assertSafeOutboundUrl(..., ALLOW_PRIVATE)`, and again in `create` with the user's
  policy. That gives the provider the private-endpoint rules, DNS pinning, and no
  redirects being followed.
- **Keep every file inside its folder:**
  - Check `pathHint` and `rawPath` with `assertSafeStoragePath`.
  - Build stored names with `storedFileName()`.
  - If the backend resolves paths, as WebDAV and file systems do, refuse `.` and `..`
    segments where the request URL is built, including keys read back from storage.
- **Never put a secret in an error message or a log.** Map failures through
  `credentialFailureOf`, `isProviderBusy` and `isMissingObject`, so the UI shows the right
  message and no response body reaches the user.
- **Respect `maxBytes` on download** with `readWithinSize`, and close response bodies you
  don't read.
- **Implement `uploadFile`**, which sends a file from disk without reading it into memory. The
  type marks it optional, but the backup ZIP with photos is always a temp file, and
  `zip-strategy.ts` fails every automatic backup that includes photos on a provider without it
  ("This storage can't take backups that include photos"). The storage contract doesn't check it,
  so cover it in the provider's own test.

## Tests

- **Contract subject.** Adding the id to `STORAGE_PROVIDERS` makes the subject table in
  `provider-contracts.test.ts` fail type-checking until the provider has a contract subject.
  The storage contract (`test-helpers/provider-contracts/storage-checks.ts`) then runs on it:
  - upload and download round-trip, with unique keys;
  - delete is idempotent;
  - list stays in its folder;
  - healthCheck answers with a boolean;
  - parent-directory paths are refused;
  - a file name cannot place the file outside its folder.

  The descriptor contract checks the schema and the catalog entry.
- **Local test server.** A provider that talks HTTP is tested against a small server bound
  to `127.0.0.1` on port 0, like `fake-webdav-server.ts`. Make it refuse what real servers
  refuse, for example a `PUT` into a folder that doesn't exist, so the tests catch the same
  mistakes.
- **The provider's own test** covers what the contract can't:
  - credentials never appear in responses, logs or the database in clear;
  - an address change without re-entering the secret is refused;
  - each error maps to the right message.
- **Postgres.** Add the test file to `backend/src/test-helpers/postgres-suites.txt`.
