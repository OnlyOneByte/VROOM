import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESTORE_PART_MAX_BYTES } from '../api/sync/restore-body-limit';
import { GLOBAL_MAX_BODY_SIZE } from '../app';
import { CONFIG } from '../config';
import { dialectFromUrl } from '../db/dialect/active';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../test-helpers/http-client';
import { parseTrustedProxies } from '../utils/client-ip';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = join(HERE, '..');
const REPO_ROOT = join(HERE, '..', '..', '..');

const COMPOSE = 'docs/examples/docker-compose.yml';
const PORTAINER = 'docs/examples/portainer-stack.yml';
const ENV_EXAMPLE = 'docs/examples/.env.example';
const DEPLOYMENT_GUIDE = 'docs/deployment.md';
const STACKS = [COMPOSE, PORTAINER];

const SCHEMA_KEY = /^ {2}([A-Z][A-Z0-9_]*):/gm;
const ENV_FILE_KEY = /^([A-Z][A-Z0-9_]*)=/gm;
const COMPOSE_VAR_REF = /\$\{([A-Z][A-Z0-9_]*)/g;
const YAML_ENV_KEY = /^\s*-?\s*([A-Z][A-Z0-9_]*)\s*[:=]/gm;
const REQUIRED_FIELD = /field: '([A-Z_]+)'/g;
const PROCESS_ENV_READ = /process\.env\.([A-Z][A-Z0-9_]*)/g;
const OAUTH_APP_READ = /oauthApp\('([A-Z][A-Z0-9_]*)'/g;
const OAUTH_APP_SETTINGS = ['CLIENT_ID', 'CLIENT_SECRET', 'REDIRECT_URI', 'LINK_REDIRECT_URI'];
const VROOM_IMAGE_TAG = /image: ghcr\.io\/onlyonebyte\/vroom\/(?:backend|frontend):(\S+)/g;
const MOVING_TAG_RULE = /type=(?:raw,value=latest|semver,pattern=\{\{major\}\}\.\{\{minor\}\}),/;
const CALLBACK_URL = /https?:\/\/[^\s`'"<>)|]*\/auth\/callback\/[^\s`'"<>),|]*/g;
const KEY_KEPT_WITH_DATA =
  /\b(?:back(?:\s+\S+){0,3}\s+up|keep|store)\b[^.;:—]*\bwith the (?:database|backup|dump)/gi;
const KEY_BACKED_UP_APART =
  /\bback(?:\s+\S+){0,3}\s+up\b[^.;:]*\bapart from (?:all )?the database backups\b/i;
const ENCRYPTION_KEY_PASSAGES = [
  { source: DEPLOYMENT_GUIDE, from: '`PROVIDER_ENCRYPTION_KEY` is the AES-256-GCM', to: '\n\n' },
  {
    source: DEPLOYMENT_GUIDE,
    from: '- **Backups.** The SQLite backup',
    to: '#### Moving from SQLite',
  },
  { source: DEPLOYMENT_GUIDE, from: '### Rotating the encryption key', to: '\n## ' },
  { source: ENV_EXAMPLE, from: '# AES-256-GCM key', to: 'PROVIDER_ENCRYPTION_KEY=' },
  { source: PORTAINER, from: '# PROVIDER_ENCRYPTION_KEY=', to: '# FRONTEND_URL=' },
];

function repoFile(relative: string): string {
  return readFileSync(join(REPO_ROOT, relative), 'utf8');
}

function matches(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map((match) => match[1]);
}

function proseOf(relative: string): string {
  return asProse(repoFile(relative));
}

function asProse(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/^\s*#+/, '').trim())
    .join(' ')
    .replace(/\s+/g, ' ');
}

function backendEnvKeys(stack: string): string[] {
  const yaml = repoFile(stack);
  const service = yaml.slice(yaml.search(/^ {2}backend:$/m));
  const body = service
    .slice(service.search(/^ {4}environment:$/m))
    .split('\n')
    .slice(1);
  const end = body.findIndex((line) => /^ {0,4}\S/.test(line));
  return matches((end === -1 ? body : body.slice(0, end)).join('\n'), YAML_ENV_KEY);
}

function requiredInProduction(): string[] {
  const config = repoFile('backend/src/config.ts');
  const validator = config.slice(config.indexOf('export const validateProductionConfig'));
  return matches(validator, REQUIRED_FIELD);
}

function backendReadsEnvVars(): Set<string> {
  const config = repoFile('backend/src/config.ts');
  const read = new Set(matches(config, SCHEMA_KEY));
  const sources = readdirSync(SRC_ROOT, { recursive: true, encoding: 'utf8' })
    .map((file) => file.split(sep).join('/'))
    .filter((file) => file.endsWith('.ts') && !/__tests__|test-helpers/.test(file));
  for (const file of sources) {
    const source = readFileSync(join(SRC_ROOT, file), 'utf8');
    for (const name of matches(source, PROCESS_ENV_READ)) read.add(name);
    for (const prefix of matches(source, OAUTH_APP_READ)) {
      for (const name of OAUTH_APP_SETTINGS) read.add(`${prefix}_${name}`);
    }
  }
  return read;
}

const MEGABYTE = 1024 * 1024;
const RESTORE_PATH = '/api/v1/sync/restore/from-backup';
const NGINX_EXAMPLE = /```nginx\n([\s\S]*?)```/;
const NGINX_LOCATION = /location\s+([^{]+?)\s*\{([^}]*)\}/g;
const BODY_SIZE_CAP = /client_max_body_size\s+(\d+)m;/;
function nginxExample(): string {
  const example = repoFile(DEPLOYMENT_GUIDE).match(NGINX_EXAMPLE)?.[1];
  expect(example, `no nginx example found in ${DEPLOYMENT_GUIDE}`).toBeTruthy();
  return example ?? '';
}

function capMb(block: string): number | null {
  const cap = block.match(BODY_SIZE_CAP)?.[1];
  return cap ? Number(cap) : null;
}

function serverCapMb(): number | null {
  const example = nginxExample();
  return capMb(example.slice(0, example.indexOf('location ')));
}

function locationBlocks(): { header: string; body: string }[] {
  return [...nginxExample().matchAll(NGINX_LOCATION)].map(([, header, body]) => ({ header, body }));
}

const RESTORE_PART_SAMPLE_PATH =
  '/api/v1/sync/restore/uploads/00000000-0000-4000-8000-000000000000/parts/0';

function locationFor(path: string): { header: string; body: string } | undefined {
  return locationBlocks().find(({ header }) => {
    const pattern = header.replace(/^~\s*/, '');
    return header.startsWith('~') && new RegExp(pattern).test(path);
  });
}

function restoreLocation(): { header: string; body: string } | undefined {
  return locationFor(RESTORE_PATH);
}

function documentedCallbackPaths(): { source: string; url: string; path: string }[] {
  return [...STACKS, ENV_EXAMPLE, DEPLOYMENT_GUIDE].flatMap((source) =>
    [...repoFile(source).matchAll(CALLBACK_URL)]
      .map((match) => match[0].replace(/[.,]+$/, ''))
      .map((url) => ({ source, url, path: new URL(url).pathname }))
  );
}

describe('documented deployment examples match the backend', () => {
  test('the sources parse (guard is live, not a no-op)', () => {
    expect(requiredInProduction()).toContain('PROVIDER_ENCRYPTION_KEY');
    expect(backendReadsEnvVars().has('DATABASE_URL')).toBe(true);
    expect(backendReadsEnvVars().has('SESSION_SECRET')).toBe(false);
    for (const stack of STACKS) {
      expect(backendEnvKeys(stack), `no backend environment block found in ${stack}`).toContain(
        'NODE_ENV'
      );
    }
    expect(matches(repoFile(ENV_EXAMPLE), ENV_FILE_KEY).length).toBeGreaterThan(5);
    expect(documentedCallbackPaths().length).toBeGreaterThan(3);
  });

  test('every production-required variable reaches the container in both example stacks', () => {
    const required = requiredInProduction();
    for (const stack of STACKS) {
      const passed = backendEnvKeys(stack);
      expect(
        required.filter((name) => !passed.includes(name)),
        `${stack} does not pass these through, so the backend exits on first boot in production ` +
          'and no value in `.env` can reach it'
      ).toEqual([]);
    }
  });

  test('every production-required variable is documented in the example env file', () => {
    const defined = matches(repoFile(ENV_EXAMPLE), ENV_FILE_KEY);
    expect(
      requiredInProduction().filter((name) => !defined.includes(name)),
      `${ENV_EXAMPLE} is what a self-hoster copies to .env; a required variable missing from it ` +
        'is a startup failure they have to diagnose from the logs'
    ).toEqual([]);
  });

  test('no example stack passes the backend a variable it no longer reads', () => {
    const read = backendReadsEnvVars();
    for (const stack of STACKS) {
      expect(
        backendEnvKeys(stack).filter((name) => !read.has(name)),
        `${stack} passes variables nothing in the backend reads. A dead variable in a deployment ` +
          'example reads as a live requirement — delete it here and from the docs.'
      ).toEqual([]);
    }
  });

  test('no deployment doc tells operators to keep the encryption key with the data', () => {
    expect('Back up the new key with the database'.match(KEY_KEPT_WITH_DATA)).not.toBeNull();
    const advice = [...STACKS, ENV_EXAMPLE, DEPLOYMENT_GUIDE].flatMap((source) =>
      [...proseOf(source).matchAll(KEY_KEPT_WITH_DATA)].map((match) => `${source}: ${match[0]}`)
    );
    expect(
      advice,
      'PROVIDER_ENCRYPTION_KEY decrypts every stored provider credential: a copy kept with the ' +
        'database backups lets anyone holding a leaked backup read them. Say to keep it apart.'
    ).toEqual([]);
  });

  test('every encryption key passage still says to back the key up apart from the backups', () => {
    expect('Back up the new key, apart from the database backups.').toMatch(KEY_BACKED_UP_APART);
    const silent = ENCRYPTION_KEY_PASSAGES.filter(({ source, from, to }) => {
      const text = repoFile(source);
      const start = text.indexOf(from);
      expect(start, `${source} no longer has the passage starting "${from}"`).toBeGreaterThan(-1);
      const end = text.indexOf(to, start + from.length);
      return !KEY_BACKED_UP_APART.test(asProse(text.slice(start, end === -1 ? undefined : end)));
    }).map(({ source, from }) => `${source}: ${from}`);
    expect(
      silent,
      'losing PROVIDER_ENCRYPTION_KEY loses every stored provider credential, so each passage ' +
        'about it must still say to back it up, apart from the database backups'
    ).toEqual([]);
  });

  test('the compose file and the example env file describe the same variables', () => {
    const referenced = [...new Set(matches(repoFile(COMPOSE), COMPOSE_VAR_REF))].sort();
    const defined = [...new Set(matches(repoFile(ENV_EXAMPLE), ENV_FILE_KEY))].sort();
    expect(
      defined,
      `${ENV_EXAMPLE} and ${COMPOSE} are copied as a pair: a variable in only one of them is ` +
        'either a setting that never reaches a container or a documented setting nothing uses'
    ).toEqual(referenced);
  });

  test('the compose file pins one released VROOM image tag for both services', () => {
    const tags = matches(repoFile(COMPOSE), VROOM_IMAGE_TAG);
    expect(tags.length).toBe(2);
    expect(
      new Set(tags).size,
      `${COMPOSE} must run the backend and frontend from the same release`
    ).toBe(1);
    expect(
      tags[0],
      `${COMPOSE} is the Quick Start: pin a published X.Y.Z tag, never latest, dev or main`
    ).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test('a pre-release never moves the latest or X.Y image tags', () => {
    const job = repoFile('.github/workflows/ci-cd.yml').split('publish-images:')[1] ?? '';
    const moving = job.split('\n').filter((line) => MOVING_TAG_RULE.test(line));
    expect(moving.length).toBe(2);
    for (const line of moving) expect(line).toContain('!github.event.release.prerelease');
    expect(job, 'the action would otherwise add latest on its own').toMatch(
      /flavor: \|\s+latest=false/
    );
  });

  describe('documented OAuth callback URLs', () => {
    let ctx: TestApp;

    beforeAll(async () => {
      ctx = await createTestApp();
    }, SETUP_TIMEOUT_MS);

    const statusFor = async (path: string) => (await ctx.app.request(path)).status;

    test('all resolve to a mounted route', async () => {
      const dead: string[] = [];
      for (const { source, url, path } of documentedCallbackPaths()) {
        if ((await statusFor(path)) === 404) dead.push(`${source}: ${url}`);
      }
      expect(
        dead,
        'these documented callback URLs name paths the backend does not serve, so a user who ' +
          `registers one gets a 404 after granting consent: ${dead.join(', ')}`
      ).toEqual([]);
    });

    test('an unmounted callback path DOES 404 (the probe can tell the difference)', async () => {
      expect(await statusFor('/auth/callback/google')).toBe(404);
      expect(await statusFor('/api/v1/auth/callback/google')).not.toBe(404);
    });

    test('the restore part path the nginx example widens is a route the backend serves', async () => {
      const res = await ctx.app.request(RESTORE_PART_SAMPLE_PATH, { method: 'PUT' });
      expect(res.status).not.toBe(404);
    });

    test('the restore path the nginx example widens is a route the backend serves', async () => {
      const res = await ctx.app.request(RESTORE_PATH, { method: 'POST' });
      expect(
        res.status,
        'if the restore route moved, the nginx example below widens a path that no longer exists'
      ).not.toBe(404);
    });
  });

  describe('the documented nginx example', () => {
    test('allows a full-size restore upload', () => {
      const restore = restoreLocation();
      expect(
        restore,
        `the nginx example has no location block matching ${RESTORE_PATH}, so the server-wide cap ` +
          'applies and a backup over that size is 413d at the proxy'
      ).toBeTruthy();
      const allowed = (capMb(restore?.body ?? '') ?? 0) * MEGABYTE;
      expect(allowed).toBeGreaterThanOrEqual(CONFIG.backup.maxUploadSize);
    });

    test('allows a full-size part of a restore uploaded in parts', () => {
      const part = locationFor(RESTORE_PART_SAMPLE_PATH);
      expect(
        part,
        `the nginx example has no location block for ${RESTORE_PART_SAMPLE_PATH}`
      ).toBeTruthy();
      expect((capMb(part?.body ?? '') ?? 0) * MEGABYTE).toBeGreaterThanOrEqual(
        RESTORE_PART_MAX_BYTES
      );
    });

    test('does not raise the cap for every other route', () => {
      const appCapMb = GLOBAL_MAX_BODY_SIZE / MEGABYTE;
      const serverCap = serverCapMb();
      expect(serverCap, 'the example must still cap bodies: nginx defaults to 1MB').not.toBeNull();
      expect(serverCap).toBe(appCapMb);
      expect(serverCap ?? 0).toBeLessThan(capMb(restoreLocation()?.body ?? '') ?? 0);
    });
  });
});

describe('the trusted proxy recipes in docs/deployment.md', () => {
  const guide = () => repoFile(DEPLOYMENT_GUIDE);
  const recipeTable = () => {
    const text = guide();
    const start = text.indexOf('| Setup | `TRUSTED_PROXY_IPS` |');
    return text.slice(start, text.indexOf('\n\n', start)).split('\n').slice(2);
  };
  const trustedValues = () =>
    recipeTable().flatMap((row) =>
      [...(row.split('|')[2] ?? '').matchAll(/`([0-9a-f.:/]+)`/g)].map((match) => match[1] ?? '')
    );

  test('every documented value is a single address, never a range', () => {
    const values = trustedValues();
    expect(values.length).toBeGreaterThanOrEqual(3);
    for (const value of values) {
      expect(() => parseTrustedProxies([value])).not.toThrow();
      expect(value).not.toContain('/');
    }
  });

  test('the pinned network snippet matches the addresses the table trusts', () => {
    const values = trustedValues();
    const tunnel = /ipv4_address: ([0-9.]+)/.exec(guide())?.[1] ?? 'missing ipv4_address';
    const gateway = /gateway: ([0-9.]+)/.exec(guide())?.[1] ?? 'missing gateway';
    expect(values).toContain(tunnel);
    expect(values).toContain(gateway);
  });
});

describe('the Postgres example', () => {
  const OVERRIDE = 'docs/examples/docker-compose.postgres.yml';

  test('Postgres publishes no port and the password comes fail-fast from .env', () => {
    const yaml = repoFile(OVERRIDE);
    expect(yaml).not.toMatch(/^\s*ports:/m);
    expect(yaml).toContain('POSTGRES_PASSWORD=${POSTGRES_PASSWORD:?');
    expect(yaml).not.toMatch(/POSTGRES_PASSWORD=[^$\s]/);
    expect(yaml).toMatch(/image: postgres:\d+\.\d+-alpine/);
  });

  test('the backend gets a postgres:// URL for the stack service, which it opens as Postgres', () => {
    const url = repoFile(OVERRIDE).match(/DATABASE_URL=(.+)$/m)?.[1] ?? '';
    expect(url).toStartWith('postgres://vroom:${POSTGRES_PASSWORD:?');
    expect(url).toEndWith('@postgres:5432/vroom');
    expect(dialectFromUrl(url)).toBe('pg');
    expect(backendEnvKeys(OVERRIDE)).toEqual(['DATABASE_URL']);
  });

  test('the CI move job keeps its Postgres service on the runner loopback', () => {
    const job = repoFile('.github/workflows/ci-cd.yml').split('postgres-move-smoke:')[1] ?? '';
    expect(job).toContain('- 127.0.0.1:5432:5432');
    expect(job).not.toMatch(/- "?5432:5432/);
  });

  test('every CI Postgres service runs the image the example ships', () => {
    const example = (Bun.YAML.parse(repoFile(OVERRIDE)) as ComposeImages).services.postgres?.image;
    expect(example).toMatch(/^postgres:\d+\.\d+-alpine$/);
    const images = ciPostgresServiceImages();
    expect(Object.keys(images)).toEqual(
      expect.arrayContaining(['backend-postgres/postgres', 'postgres-move-smoke/postgres'])
    );
    const jobs = serviceWorkflow().jobs;
    for (const [service, image] of Object.entries(images)) {
      expect(image, `${service} must take its image from the compose example`).toBe(
        POSTGRES_IMAGE_OUTPUT
      );
      expect(jobs[service.split('/')[0]]?.needs).toContain(POSTGRES_IMAGE_JOB);
    }
    expect(jobs[POSTGRES_IMAGE_JOB]?.outputs).toEqual({
      image: `\${{ steps.${POSTGRES_IMAGE_STEP}.outputs.image }}`,
    });
    expect(readPostgresImage(REPO_ROOT)).toEqual({ exitCode: 0, output: `image=${example}\n` });
  });

  test('the CI image step reads a newly pinned tag from the example alone', () => {
    const dir = composeCopyWithImage('postgres:99.1-alpine');
    try {
      expect(readPostgresImage(dir)).toEqual({
        exitCode: 0,
        output: 'image=postgres:99.1-alpine\n',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    [
      'an inline comment on the image line',
      (compose: string) =>
        compose.replace(EXAMPLE_POSTGRES_IMAGE_LINE, '$& # pinned by Dependabot'),
    ],
    [
      'another service on the same image',
      (compose: string) =>
        compose.replace(
          /^ {2}postgres:$/m,
          '  postgres-replica:\n    image: postgres:17.12-alpine\n\n  postgres:'
        ),
    ],
    [
      'another service on another image',
      (compose: string) =>
        compose.replace(
          /^ {2}postgres:$/m,
          '  postgres-old:\n    image: postgres:16.1-alpine\n\n  postgres:'
        ),
    ],
  ])('the CI image step writes one output from services.postgres.image with %s', (_, edit) => {
    const example = (Bun.YAML.parse(repoFile(OVERRIDE)) as ComposeImages).services.postgres?.image;
    const dir = composeCopy(edit);
    try {
      expect(readPostgresImage(dir)).toEqual({ exitCode: 0, output: `image=${example}\n` });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('dependabot bumps the example Postgres within its major only', () => {
    const ignores = dependabotIgnores('docker-compose', 'postgres');
    expect(ignores).toEqual([
      { 'dependency-name': 'postgres', 'update-types': ['version-update:semver-major'] },
    ]);
  });

  test.each(['postgres:17-alpine', 'postgres:latest', 'postgres:17.12'])(
    'the CI image step fails on an unpinned tag: %s',
    (tag) => {
      const dir = composeCopyWithImage(tag);
      try {
        expect(readPostgresImage(dir)).toEqual({ exitCode: 1, output: '' });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  test('the required Postgres job fails, not skips, when the image step fails', () => {
    const job = serviceWorkflow().jobs['backend-postgres'];
    expect(job?.if).toBe(`\${{ !cancelled() }}`);
    const guard = job?.steps?.[0];
    expect(guard?.env?.RESULT).toBe(`\${{ needs.${POSTGRES_IMAGE_JOB}.result }}`);
    expect(guard?.run).toContain('[ "$RESULT" = success ] || exit 1');
  });
});

describe('the Litestream example', () => {
  const OVERRIDE = 'docs/examples/docker-compose.litestream.yml';
  const LITESTREAM = 'docs/examples/litestream.yml';

  test('it turns the backend checkpoints off with a value the backend reads', () => {
    expect(backendEnvKeys(OVERRIDE)).toEqual(['WAL_CHECKPOINTS']);
    expect(repoFile(OVERRIDE)).toContain('- WAL_CHECKPOINTS=off');
    expect(backendReadsEnvVars().has('WAL_CHECKPOINTS')).toBe(true);
  });

  test('it publishes no port, takes secrets fail-fast from .env, and pins the image', () => {
    const yaml = repoFile(OVERRIDE);
    expect(yaml).not.toMatch(/^ {4}ports:/m);
    for (const name of [
      'LITESTREAM_ACCESS_KEY_ID',
      'LITESTREAM_SECRET_ACCESS_KEY',
      'LITESTREAM_BUCKET',
      'LITESTREAM_ENDPOINT',
    ]) {
      expect(yaml).toContain(`${name}=\${${name}:?`);
    }
    expect(yaml).toMatch(/image: litestream\/litestream:\d+\.\d+\.\d+/);
  });

  test('it replicates the database file the backend writes', () => {
    expect(repoFile(LITESTREAM)).toContain('- path: /data/vroom.db');
    expect(repoFile(OVERRIDE)).toContain('- vroom-data:/data');
    expect(repoFile(COMPOSE)).toContain('DATABASE_URL=/app/data/vroom.db');
  });

  test("it runs as the backend image's user, so the shared volume stays writable by the backend", () => {
    expect(repoFile('backend/Dockerfile')).toMatch(/^USER bun$/m);
    expect(repoFile(OVERRIDE)).toMatch(/^ {4}user: "1000:1000"$/m);
  });

  test('the restore drill runs both containers as the host user and gives the drill backend no .env', () => {
    const runs = drillBlock().split('docker run').slice(1);
    expect(runs).toHaveLength(2);
    for (const run of runs) expect(run).toContain('--user "$(id -u):$(id -g)"');
    expect(runs[1]).not.toContain('--env-file');
    expect(runs[1]).toContain('-p 127.0.0.1:');
  });

  test('restore drill passes only the backup settings', () => {
    const addOn = (Bun.YAML.parse(repoFile(OVERRIDE)) as ComposeLitestream).services.litestream;
    const names = (addOn?.environment ?? []).map((entry) => entry.split('=')[0]);
    expect(names).toHaveLength(4);

    expect(drillRestoreWords().join(' ')).toBe(
      [
        'docker run --rm --user "$(id -u):$(id -g)"',
        '-v "$PWD/litestream.yml:/etc/litestream.yml:ro" -v "$dir:/out"',
        ...names.map((name) => `-e ${name}`),
        `${addOn?.image} restore -o /out/vroom.db /data/vroom.db &&`,
      ].join(' ')
    );

    const lines = drillBlock()
      .split('\n')
      .map((line) => line.trim());
    expect(lines.slice(2, 8)).toEqual([
      '(',
      ...names.map((name) => `: "\${${name}:?set ${name} first}"`),
      `export ${names.join(' ')}`,
    ]);
    expect(lines.at(-2)).toBe(')');
  });

  test('the restore drill names its backend container after its own temp directory before starting it', () => {
    const block = drillBlock();
    const lines = block.split('\n').map((line) => line.trim());
    const setup = lines.indexOf('dir=$(mktemp -d) || exit 1');
    expect(setup).toBe(8);
    expect(lines.slice(setup, setup + 3)).toEqual([
      'dir=$(mktemp -d) || exit 1',
      `log=$(mktemp "\${TMPDIR:-/tmp}/vroom-drill-log.XXXXXX") || exit 1`,
      'name="vroom-drill-$(basename "$dir")"',
    ]);
    const naming = block.indexOf('name="vroom-drill-$(basename "$dir")"');
    expect(naming).toBeLessThan(block.indexOf('trap '));
    expect(naming).toBeLessThan(block.indexOf('docker run'));
    expect(block).toMatch(/^ {2}docker run -d --name "\$name" /m);
    expect(block).not.toContain('$$');
    expect(block).not.toContain('docker stop');
  });

  test('the restore drill writes only to the paths it reserved and checked', () => {
    const block = drillBlock();
    const reserved = block.indexOf('|| exit 1\n  name=');
    expect(reserved).toBeGreaterThan(-1);
    expect(reserved).toBeLessThan(block.indexOf('drill_cleanup() {'));
    expect(reserved).toBeLessThan(block.indexOf('trap '));
    const targets = [...block.matchAll(/\d*>(?!&)\s*("[^"]*"|[^\s;)]+)/g)].map((match) => match[1]);
    expect(new Set(targets)).toEqual(new Set(['"$log"', '/dev/null']));
    expect(block).not.toContain('$dir.log');
    expect(block.match(/rm -rf/g)).toHaveLength(1);
  });

  test('the restore drill keeps its directory unless Docker confirms its backend container is gone', () => {
    const block = drillBlock();
    expect(block).toMatch(/^ {2}trap 'drill_cleanup "\$\?"' EXIT$/m);
    const trap = block.indexOf("trap 'drill_cleanup");
    expect(trap).toBeLessThan(block.indexOf('docker run'));
    expect(trap).toBeLessThan(block.indexOf('for try in'));
    expect(block).toMatch(/^ {2}trap 'drill_cleanup "\$\?"' EXIT\n {2}docker run --rm /m);
    const body = block
      .slice(block.indexOf('drill_cleanup() {'), block.indexOf("trap 'drill_cleanup"))
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    expect(body).toEqual([
      'drill_cleanup() {',
      'set +e',
      'status=$1',
      'if [ "$status" -ne 0 ]; then',
      'docker logs "$name" >"$log" 2>&1',
      'echo "drill backend log: $log" >&2',
      'else',
      'rm -f "$log"',
      'fi',
      'docker rm -f "$name" >/dev/null 2>&1',
      `if listed=$(docker ps -a --filter "name=^\${name}$" --format '{{.Names}}') && [ -z "$listed" ]; then`,
      'rm -rf "$dir"',
      'else',
      'echo "warning: Docker did not confirm drill container $name is gone, so $dir was left in place" >&2',
      'fi',
      '}',
    ]);
  });

  test('the restore drill fails on an unhealthy or silent /health within a bounded number of tries', () => {
    const block = drillBlock();
    const probe = block.slice(block.indexOf('for try in'), block.lastIndexOf('done'));
    expect(block).toMatch(/backend:\$TAG &&\n {2}for try in 1 2 3 4 5 6; do\n/);
    expect(probe).toContain(
      'curl --fail --silent --show-error --max-time 10 http://127.0.0.1:3091/health && break'
    );
    expect(probe).toContain('[ "$try" -lt 6 ] || exit 1');
  });

  test('the restore drill runs the Litestream image the add-on pins', () => {
    const addOn = (Bun.YAML.parse(repoFile(OVERRIDE)) as ComposeImages).services.litestream?.image;
    expect(addOn).toMatch(/^litestream\/litestream:\d+\.\d+\.\d+$/);
    expect(drillRestoreImage()).toBe(addOn);
  });
});

type ComposeImages = { services: Record<string, { image?: string }> };
type ComposeLitestream = {
  services: Record<string, { image?: string; environment?: string[] } | undefined>;
};
type ServiceStep = {
  id?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type ServiceJob = {
  needs?: string | string[];
  if?: string;
  outputs?: Record<string, string>;
  services?: Record<string, { image?: unknown }>;
  steps?: ServiceStep[];
};
type ServiceWorkflow = { jobs: Record<string, ServiceJob> };

const POSTGRES_IMAGE_JOB = 'postgres-image';
const POSTGRES_IMAGE_STEP = 'read';
const POSTGRES_IMAGE_OUTPUT = `\${{ needs.${POSTGRES_IMAGE_JOB}.outputs.image }}`;
const POSTGRES_EXAMPLE = 'docs/examples/docker-compose.postgres.yml';
const EXAMPLE_POSTGRES_IMAGE_LINE = /^ {4}image: postgres:\S+$/m;

function serviceWorkflow(): ServiceWorkflow {
  return Bun.YAML.parse(repoFile('.github/workflows/ci-cd.yml')) as ServiceWorkflow;
}

function composeCopy(edit: (compose: string) => string): string {
  const dir = mkdtempSync(join(tmpdir(), 'pg-image-'));
  mkdirSync(join(dir, 'docs/examples'), { recursive: true });
  const original = repoFile(POSTGRES_EXAMPLE);
  const edited = edit(original);
  expect(edited).not.toBe(original);
  writeFileSync(join(dir, POSTGRES_EXAMPLE), edited);
  return dir;
}

function composeCopyWithImage(image: string): string {
  return composeCopy((compose) =>
    compose.replace(EXAMPLE_POSTGRES_IMAGE_LINE, `    image: ${image}`)
  );
}

function readPostgresImage(root: string): { exitCode: number | null; output: string } {
  const job = serviceWorkflow().jobs[POSTGRES_IMAGE_JOB];
  const step = job?.steps?.find((s) => s.id === POSTGRES_IMAGE_STEP);
  expect(step?.run, `${POSTGRES_IMAGE_JOB} needs a step with id read`).toBeTruthy();
  const outputDir = mkdtempSync(join(tmpdir(), 'pg-output-'));
  const output = join(outputDir, 'output');
  writeFileSync(output, '');
  try {
    const run = Bun.spawnSync(['bash', '-e', '-c', step?.run ?? 'exit 1'], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: output },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { exitCode: run.exitCode, output: readFileSync(output, 'utf8') };
  } finally {
    rmSync(outputDir, { recursive: true, force: true });
  }
}

function ciPostgresServiceImages(): Record<string, unknown> {
  const workflow = serviceWorkflow();
  const images: Record<string, unknown> = {};
  for (const [job, { services }] of Object.entries(workflow.jobs)) {
    for (const [name, { image }] of Object.entries(services ?? {})) {
      if (name.includes('postgres') || String(image).includes('postgres')) {
        images[`${job}/${name}`] = image;
      }
    }
  }
  return images;
}

function drillBlock(): string {
  return repoFile(DEPLOYMENT_GUIDE).split('### Restore drill')[1].split('```')[1];
}

function drillRestoreWords(): string[] {
  const commands = drillBlock()
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((line) => line.trim());
  const restore = commands.find((line) => /^docker run .* restore /.test(line)) ?? '';
  return restore.split(/\s+/);
}

function drillRestoreImage(): string | undefined {
  const words = drillRestoreWords();
  return words[words.indexOf('restore') - 1];
}

function publishedPorts(stack: string, name: string): string[] {
  const yaml = repoFile(stack);
  const service = yaml.slice(yaml.search(new RegExp(`^ {2}${name}:$`, 'm')));
  const lines = service
    .slice(service.search(/^ {4}ports:$/m))
    .split('\n')
    .slice(1);
  const end = lines.findIndex((line) => /^ {0,4}\S/.test(line));
  return lines.slice(0, end).filter((line) => /^ {6}- /.test(line));
}

describe('published ports in the example stacks', () => {
  test.each(STACKS)('%s publishes the backend on loopback only', (stack) => {
    const published = publishedPorts(stack, 'backend');
    expect(published.length).toBeGreaterThan(0);
    for (const line of published) expect(line).toMatch(/^ {6}- "127\.0\.0\.1:/);
  });

  test("the auto-updater's Docker-controlling dashboard is published on loopback only", () => {
    const published = publishedPorts(PORTAINER, 'tugtainer');
    expect(published.length).toBeGreaterThan(0);
    for (const line of published) expect(line).toMatch(/^ {6}- "127\.0\.0\.1:/);
    expect(repoFile(PORTAINER)).toContain('/var/run/docker.sock');
  });
});

type ComposeVolume = string | { type?: string; source?: string; target?: string };
type ComposeNetworkDefinition = { name?: string; internal?: boolean } | null;
type ComposeService = {
  image?: string;
  container_name?: string;
  volumes?: ComposeVolume[];
  volumes_from?: string[];
  networks?: string[] | Record<string, unknown>;
  network_mode?: string;
};
type ComposeStack = {
  services?: Record<string, ComposeService>;
  networks?: Record<string, ComposeNetworkDefinition>;
  volumes?: Record<string, unknown>;
};
type Deployment = Required<ComposeStack>;

const SOCKET_FILE = /(^|\/)docker\.sock$/;
const SOCKET_ANCESTORS = ['/', '/var', '/var/run', '/run'];
const NAMED_VOLUME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const RELATIVE_PATH = /^(\.|~)(\/|$)/;
const NAMESPACE_REFERENCE = /^(service|container):(.+)$/;
const NON_BIND_MOUNT_TYPES = ['volume', 'tmpfs'];
const APP_SERVICE_NAMES = ['backend', 'frontend', 'cloudflared'];
const APP_IMAGE = /^(ghcr\.io\/onlyonebyte\/vroom\/|cloudflare\/cloudflared)/;
const EXAMPLES_DIR = 'docs/examples';
const DEPLOYMENTS = [
  [PORTAINER],
  [COMPOSE],
  [COMPOSE, POSTGRES_EXAMPLE],
  [COMPOSE, 'docs/examples/docker-compose.litestream.yml'],
];

function networkKeys(networks: ComposeService['networks']): string[] {
  if (!networks) return [];
  return Array.isArray(networks) ? networks : Object.keys(networks);
}

function mergeService(prior: ComposeService, next: ComposeService): ComposeService {
  return {
    ...prior,
    ...next,
    volumes: [...(prior.volumes ?? []), ...(next.volumes ?? [])],
    volumes_from: [...(prior.volumes_from ?? []), ...(next.volumes_from ?? [])],
    networks: [...networkKeys(prior.networks), ...networkKeys(next.networks)],
  };
}

function mergeStacks(stacks: ComposeStack[]): Deployment {
  const merged: Deployment = { services: {}, networks: {}, volumes: {} };
  for (const stack of stacks) {
    for (const [name, service] of Object.entries(stack.services ?? {})) {
      merged.services[name] = mergeService(merged.services[name] ?? {}, service);
    }
    Object.assign(merged.networks, stack.networks);
    Object.assign(merged.volumes, stack.volumes);
  }
  return merged;
}

function loadDeployment(files: string[]): Deployment {
  return mergeStacks(files.map((file) => Bun.YAML.parse(repoFile(file)) as ComposeStack));
}

function fixture(yaml: string): Deployment {
  return mergeStacks([Bun.YAML.parse(yaml) as ComposeStack]);
}

function unclassifiable(service: string, what: string, value: unknown): Error {
  return new Error(`${service}: cannot classify ${what} ${JSON.stringify(value)}`);
}

function normalizedPath(source: string): string {
  const path = posix.normalize(source);
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

function exposesSocket(hostPath: string): boolean {
  const path = normalizedPath(hostPath);
  return SOCKET_FILE.test(path) || SOCKET_ANCESTORS.includes(path);
}

function bindSourceExposesSocket(service: string, source: string): boolean {
  if (source.includes('$')) throw unclassifiable(service, 'bind source', source);
  if (source.startsWith('/')) return exposesSocket(source);
  if (RELATIVE_PATH.test(source) && !source.split('/').includes('..')) {
    return SOCKET_FILE.test(normalizedPath(source));
  }
  throw unclassifiable(service, 'bind source', source);
}

function shortVolumeExposesSocket(service: string, volume: string): boolean {
  if (volume.includes('$')) throw unclassifiable(service, 'volume', volume);
  const [source, ...rest] = volume.split(':');
  if (rest.length === 0 || NAMED_VOLUME.test(source)) return false;
  return bindSourceExposesSocket(service, source);
}

function volumeExposesSocket(service: string, volume: ComposeVolume): boolean {
  if (typeof volume === 'string') return shortVolumeExposesSocket(service, volume);
  if (NON_BIND_MOUNT_TYPES.includes(volume.type ?? '')) return false;
  if (volume.type === 'bind' && typeof volume.source === 'string') {
    return bindSourceExposesSocket(service, volume.source);
  }
  throw unclassifiable(service, 'mount', volume);
}

function serviceByReference(deployment: Deployment, reference: string): string | undefined {
  const [kind, target] = reference.includes(':') ? reference.split(':') : ['service', reference];
  return Object.keys(deployment.services).find((name) =>
    kind === 'container' ? deployment.services[name].container_name === target : name === target
  );
}

function controlsHost(deployment: Deployment, name: string, seen: string[] = []): boolean {
  const service = deployment.services[name];
  const mounts = (service.volumes ?? []).map((volume) => volumeExposesSocket(name, volume));
  if (mounts.includes(true)) return true;
  return (service.volumes_from ?? []).some((entry) => {
    const reference = entry.replace(/:(ro|rw)$/, '');
    const source = serviceByReference(deployment, reference);
    if (!source) return true;
    return !seen.includes(source) && controlsHost(deployment, source, [...seen, name]);
  });
}

function networkIdentity(deployment: Deployment, service: string, key: string): string {
  const name = deployment.networks[key]?.name ?? key;
  if (name.includes('$')) throw unclassifiable(service, 'network name', name);
  return name;
}

function namespaceOwner(deployment: Deployment, name: string, seen: string[]): string {
  const mode = deployment.services[name].network_mode ?? '';
  const reference = NAMESPACE_REFERENCE.exec(mode);
  const owner = reference ? serviceByReference(deployment, mode) : undefined;
  if (!owner || owner === name || seen.includes(owner)) {
    throw new Error(`${name}: cannot resolve network_mode ${JSON.stringify(mode)}`);
  }
  return owner;
}

function attachments(deployment: Deployment, name: string, seen: string[] = []): string[] {
  const service = deployment.services[name];
  if (service.network_mode !== undefined) {
    const owner = namespaceOwner(deployment, name, seen);
    return attachments(deployment, owner, [...seen, name]);
  }
  const keys = networkKeys(service.networks);
  return (keys.length > 0 ? keys : ['default']).map((key) =>
    networkIdentity(deployment, name, key)
  );
}

function isAppService(deployment: Deployment, name: string): boolean {
  return APP_SERVICE_NAMES.includes(name) || APP_IMAGE.test(deployment.services[name].image ?? '');
}

function hostControlServices(deployment: Deployment): string[] {
  return Object.keys(deployment.services).filter((name) => controlsHost(deployment, name));
}

function hostControlOverlaps(deployment: Deployment): string[] {
  const networksOf = new Map(
    Object.keys(deployment.services).map((name) => [name, attachments(deployment, name)])
  );
  const appNetworks = new Set(
    Object.keys(deployment.services)
      .filter((name) => isAppService(deployment, name))
      .flatMap((name) => networksOf.get(name) ?? [])
  );
  return hostControlServices(deployment).flatMap((name) =>
    (networksOf.get(name) ?? [])
      .filter((network) => appNetworks.has(network))
      .map((network) => `${name} on ${network}`)
  );
}

function withoutOutbound(deployment: Deployment): string[] {
  const internalNetworks = new Set(
    Object.keys(deployment.networks)
      .filter((key) => deployment.networks[key]?.internal === true)
      .map((key) => deployment.networks[key]?.name ?? key)
  );
  return hostControlServices(deployment).filter((name) =>
    attachments(deployment, name).every((network) => internalNetworks.has(network))
  );
}

function isComposeStack(parsed: unknown): boolean {
  const services = (parsed as ComposeStack | null)?.services;
  return typeof services === 'object' && services !== null && !Array.isArray(services);
}

function composeFilesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.ya?ml$/.test(file))
    .filter((file) => isComposeStack(Bun.YAML.parse(readFileSync(join(root, file), 'utf8'))))
    .map((file) => file.split(sep).join('/'))
    .sort();
}

function exampleStackFiles(): string[] {
  return composeFilesUnder(join(REPO_ROOT, EXAMPLES_DIR)).map((file) => `${EXAMPLES_DIR}/${file}`);
}

describe('privileged service isolation in the example stacks', () => {
  test('every example stack file is covered by a deployment case', () => {
    const discovered = exampleStackFiles();
    const covered = new Set(DEPLOYMENTS.flat());
    expect(discovered).toContain(PORTAINER);
    expect(discovered).toContain(COMPOSE);
    expect(discovered.filter((file) => !covered.has(file))).toEqual([]);
  });

  test('stack discovery reaches compose files in nested folders', () => {
    const root = mkdtempSync(join(tmpdir(), 'vroom-stacks-'));
    try {
      mkdirSync(join(root, 'nested', 'deeper'), { recursive: true });
      writeFileSync(join(root, 'nested', 'deeper', 'compose.yaml'), 'services:\n  app: {}\n');
      writeFileSync(join(root, 'nested', 'settings.yml'), 'dbs:\n  - path: /data\n');
      expect(composeFilesUnder(root)).toEqual(['nested/deeper/compose.yaml']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the guard finds the privileged service in the Portainer stack', () => {
    expect(hostControlServices(loadDeployment([PORTAINER]))).toEqual(['tugtainer']);
  });

  test.each([
    ['a literal mount', '    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]'],
    ['the /run socket', '    volumes: ["/run/docker.sock:/var/run/docker.sock:ro"]'],
    ['a long-form bind', '    volumes: [{ type: bind, source: /var/run, target: /host-run }]'],
    ['a parent directory', '    volumes: ["/run/:/host-run:ro"]'],
    ['a parent directory with a dot segment', '    volumes: ["/var/run/.:/host-run"]'],
    ['a parent directory with a doubled slash', '    volumes: ["//var/run:/host-run"]'],
    ['a path climbing back to the socket', '    volumes: ["/var/../run/./docker.sock:/sock"]'],
    [
      'a long-form bind with a dot segment',
      '    volumes: [{ type: bind, source: /var/run/., target: /host-run }]',
    ],
    ['an inherited mount', '    volumes_from: ["holder:ro"]'],
    ['an unresolved inherited mount', '    volumes_from: ["container:elsewhere"]'],
  ])('the guard recognises %s', (_label, mount) => {
    const deployment = fixture(`
services:
  holder:
    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]
    networks: [own-net]
  helper:
${mount}
`);
    expect(hostControlServices(deployment)).toContain('helper');
  });

  test.each([
    ['a named volume', '    volumes: ["app-data:/app/data"]'],
    ['an anonymous volume', '    volumes: ["/var/run"]'],
    ['a relative bind', '    volumes: ["./litestream.yml:/etc/litestream.yml:ro"]'],
    ['a long-form named volume', '    volumes: [{ type: volume, source: app-data, target: /d }]'],
    ['a tmpfs mount', '    volumes: [{ type: tmpfs, target: /var/run }]'],
  ])('the guard does not count %s as host control', (_label, mount) => {
    const deployment = fixture(`
services:
  helper:
${mount}
`);
    expect(hostControlServices(deployment)).toEqual([]);
  });

  test.each([
    ['an interpolated short mount', `    volumes: ["\${SOCK:-/var/run/docker.sock}:/sock"]`],
    [
      'an interpolated long-form bind',
      `    volumes: [{ type: bind, source: "\${HOST_RUN_DIR}", target: /host-run }]`,
    ],
    ['a long-form mount without a type', '    volumes: [{ source: /var/run, target: /host-run }]'],
    ['an unknown mount type', '    volumes: [{ type: npipe, source: x, target: /x }]'],
    ['a bind source climbing out of the stack folder', '    volumes: ["../run:/host-run"]'],
    [
      'an interpolated mount after a recognised socket mount',
      `    volumes: ["/var/run/docker.sock:/var/run/docker.sock", "\${CONFIG_DIR}:/config"]`,
    ],
    [
      'an interpolated long-form bind after a recognised socket mount',
      `    volumes: ["/var/run/docker.sock:/sock", { type: bind, source: "\${CONFIG_DIR}", target: /config }]`,
    ],
  ])('the guard fails closed on %s', (_label, mount) => {
    const deployment = fixture(`
services:
  helper:
${mount}
`);
    expect(() => hostControlServices(deployment)).toThrow(/^helper: cannot classify/);
  });

  test.each([
    ['the same network key', '    networks: [app-net]', ['helper on app-net']],
    [
      'the backend container namespace',
      '    network_mode: container:example-backend',
      ['helper on app-net'],
    ],
    ['the backend service namespace', '    network_mode: service:backend', ['helper on app-net']],
    ['another key naming the same network', '    networks: [alias-net]', ['helper on app-net']],
  ])('a privileged service sharing %s is caught', (_label, attachment, expected) => {
    const deployment = fixture(`
networks:
  app-net: {}
  alias-net: { name: app-net, external: true }
services:
  backend:
    image: ghcr.io/onlyonebyte/vroom/backend:0.2.0
    container_name: example-backend
    networks: [app-net]
  helper:
    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]
${attachment}
`);
    expect(hostControlOverlaps(deployment)).toEqual(expected);
  });

  test('a network key whose name points elsewhere is not the same network', () => {
    const deployment = fixture(`
networks:
  app-net: { name: vroom-app }
  own-net: { name: app-net }
services:
  backend:
    image: ghcr.io/onlyonebyte/vroom/backend:0.2.0
    networks: [app-net]
  helper:
    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]
    networks: [own-net]
`);
    expect(hostControlOverlaps(deployment)).toEqual([]);
  });

  test.each([
    ['the host namespace', 'host'],
    ['no network', 'none'],
    ['the default bridge', 'bridge'],
    ['an interpolated service reference', `service:\${APP_SERVICE:-backend}`],
    ['a container outside the file', 'container:elsewhere'],
    ['a service outside the file', 'service:elsewhere'],
    ['its own namespace', 'service:helper'],
  ])('the guard fails closed on a privileged service using %s', (_label, mode) => {
    const deployment = fixture(`
services:
  backend:
    image: ghcr.io/onlyonebyte/vroom/backend:0.2.0
  helper:
    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]
    network_mode: ${JSON.stringify(mode)}
`);
    expect(() => hostControlOverlaps(deployment)).toThrow(/^helper: cannot resolve network_mode/);
  });

  test.each([
    ['no network', 'none'],
    ['the host namespace', 'host'],
    ['a container outside the file', 'container:elsewhere'],
  ])('the guard fails closed on an ordinary service using %s', (_label, mode) => {
    const deployment = fixture(`
services:
  backend:
    image: ghcr.io/onlyonebyte/vroom/backend:0.2.0
  sidecar:
    image: busybox:1.36
    network_mode: ${JSON.stringify(mode)}
  helper:
    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]
    networks: [own-net]
`);
    expect(() => hostControlOverlaps(deployment)).toThrow(/^sidecar: cannot resolve network_mode/);
  });

  test('the guard fails closed on an app service in an unresolved namespace', () => {
    const deployment = fixture(`
services:
  backend:
    image: ghcr.io/onlyonebyte/vroom/backend:0.2.0
    network_mode: host
  helper:
    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]
    networks: [own-net]
`);
    expect(() => hostControlOverlaps(deployment)).toThrow(/^backend: cannot resolve network_mode/);
  });

  test('a privileged service left on the default network beside the backend is caught', () => {
    const deployment = fixture(`
services:
  backend:
    image: ghcr.io/onlyonebyte/vroom/backend:0.2.0
  helper:
    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]
`);
    expect(hostControlOverlaps(deployment)).toEqual(['helper on default']);
  });

  test('a privileged service on only an internal network is reported as cut off', () => {
    const deployment = fixture(`
services:
  helper:
    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]
    networks: [own-net]
networks:
  own-net: { internal: true }
`);
    expect(withoutOutbound(deployment)).toEqual(['helper']);
  });

  test.each(DEPLOYMENTS.map((files) => [files.join(' + '), files]))(
    '%s keeps privileged services apart from the app and able to reach out',
    (_label, files) => {
      const deployment = loadDeployment(files as string[]);
      expect(deployment.services.backend).toBeDefined();
      expect(hostControlOverlaps(deployment)).toEqual([]);
      expect(withoutOutbound(deployment)).toEqual([]);
    }
  );
});

const HEALTHCHECK_EXEC = /^HEALTHCHECK [^\n]*\\\n\s+CMD (\[.*\])$/m;
const BACKEND_BOOT_STEP = 'Check the backend image boots until healthy';
const OLD_PROBE_PROOF_STEP = 'Check the boot check catches the old bun run -e healthcheck';

type WorkflowStep = {
  name?: string;
  if?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, string | boolean>;
};
type Stack = { services: Record<string, { healthcheck?: { test?: unknown } }> };
type Workflow = { jobs: Record<string, { steps: WorkflowStep[] }> };

function backendHealthcheck(): string[] {
  const exec = repoFile('backend/Dockerfile').match(HEALTHCHECK_EXEC)?.[1];
  expect(
    exec,
    'backend/Dockerfile HEALTHCHECK must use the exec form CMD ["bun", ...]'
  ).toBeTruthy();
  return JSON.parse(exec ?? '[]');
}

function stackBackendHealthcheck(stack: string): unknown {
  return (Bun.YAML.parse(repoFile(stack)) as Stack).services.backend?.healthcheck?.test;
}

function workflowSteps(job: string, file = '.github/workflows/ci-cd.yml'): WorkflowStep[] {
  const workflow = Bun.YAML.parse(repoFile(file)) as Workflow;
  return workflow.jobs[job]?.steps ?? [];
}

function probeOnPort(probe: string[], port: number): string[] {
  const [runtime, ...args] = probe;
  expect(runtime).toBe('bun');
  return [process.execPath, ...args.map((arg) => arg.replace(':3001/', `:${port}/`))];
}

async function probeExitCode(port: number): Promise<number> {
  const probe = Bun.spawn(probeOnPort(backendHealthcheck(), port), {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  return probe.exited;
}

async function withHealthServer(
  status: number,
  run: (port: number) => Promise<void>,
  body: string | null = null
) {
  const server = Bun.serve({ port: 0, fetch: () => new Response(body, { status }) });
  try {
    await run(server.port ?? 0);
  } finally {
    await server.stop(true);
  }
}

async function closedPort(): Promise<number> {
  let port = 0;
  await withHealthServer(200, async (open) => {
    port = open;
  });
  return port;
}

const bootStep = (job: string) => workflowSteps(job).find((s) => s.name === BACKEND_BOOT_STEP);

function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

const DOCKER_STUB = [
  'docker() {',
  'if [ "$1" = inspect ]; then for name; do :; done; if probe "$name" > /dev/null 2>&1; then echo running/healthy; else echo running/unhealthy; fi; fi;',
  'if [ "$1" = exec ] && [ -n "$IMAGE_APP_DIR" ]; then shift 2; (cd "$IMAGE_APP_DIR" && "$@"); fi;',
  '}',
].join(' ');

async function runBootGate(
  probe: string[],
  status: number,
  body: string,
  imageAppDir = ''
): Promise<{ exitCode: number; output: string }> {
  const dead = await closedPort();
  const tmp = mkdtempSync(join(tmpdir(), 'boot-gate-'));
  let result = { exitCode: -1, output: '' };
  try {
    await withHealthServer(
      status,
      async (live) => {
        const onPort = (port: number) => probeOnPort(probe, port).map(shellQuote).join(' ');
        const stubs = [
          `probe() { case "$1" in backend-check) ${onPort(live)} ;; backend-down) ${onPort(dead)} ;; esac; }`,
          DOCKER_STUB,
          `curl() { command curl "\${@//127.0.0.1:3001/127.0.0.1:${live}}"; }`,
          'sleep() { :; }',
        ];
        const gate = Bun.spawn(
          [
            'bash',
            '--noprofile',
            '--norc',
            '-eo',
            'pipefail',
            '-c',
            [...stubs, bootStep('check-images')?.run ?? 'exit 99'].join('\n'),
          ],
          {
            cwd: join(REPO_ROOT, 'backend'),
            env: {
              ...process.env,
              REF: 'vroom-backend:check',
              TMPDIR: tmp,
              IMAGE_APP_DIR: imageAppDir,
            },
            stdout: 'pipe',
            stderr: 'pipe',
          }
        );
        const [exitCode, stdout, stderr] = await Promise.all([
          gate.exited,
          new Response(gate.stdout).text(),
          new Response(gate.stderr).text(),
        ]);
        result = { exitCode, output: stdout + stderr };
      },
      body
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return result;
}

describe('the backend image healthcheck', () => {
  test('evaluates its probe with bun -e, never bun run -e, which only prints usage and exits 0', () => {
    const [runtime, flag, script] = backendHealthcheck();
    expect([runtime, flag]).toEqual(['bun', '-e']);
    expect(script).toContain('http://localhost:3001/health');
    expect(repoFile('backend/Dockerfile')).toMatch(/^\s+PORT=3001 \\$/m);
  });

  test.each(STACKS)('%s runs the same healthcheck as the image', (stack) => {
    expect(stackBackendHealthcheck(stack)).toEqual(['CMD', ...backendHealthcheck()]);
  });

  test('passes when /health answers 200', async () => {
    await withHealthServer(200, async (port) => expect(await probeExitCode(port)).toBe(0));
  });

  test('fails when /health answers 503', async () => {
    await withHealthServer(503, async (port) => expect(await probeExitCode(port)).toBe(1));
  });

  test('fails when nothing listens', async () => {
    expect(await probeExitCode(await closedPort())).toBe(1);
  });
});

describe('CI boots the backend image until healthy', () => {
  test.each(['check-images', 'build-images'])('%s boots the backend image', (job) => {
    const step = bootStep(job);
    expect(step, `${job} has no "${BACKEND_BOOT_STEP}" step`).toBeTruthy();
    expect(step?.if).toBe("matrix.image == 'backend'");
    expect(step?.run).toContain('running/healthy');
    expect(step?.run).toContain('running/unhealthy');
    expect(step?.run).toContain('-e NODE_ENV=production');
    expect(step?.run).toContain('-v /app/data');
    expect(step?.run).toContain('PROVIDER_ENCRYPTION_KEY="$(openssl rand -hex 32)"');
    expect(step?.run).toContain('createWorker("eng"');
    expect(step?.run).toContain('docker exec backend-check timeout 60 bun --no-install -e');
    expect(
      step?.run,
      'overriding the test command would check a probe the image does not ship'
    ).not.toContain('--health-cmd');
  });

  test('a pull request and a publish run the same boot check', () => {
    expect(bootStep('check-images')?.run).toBe(bootStep('build-images')?.run ?? '');
    expect(bootStep('check-images')?.env?.REF).toBe('vroom-backend:check');
    expect(bootStep('build-images')?.env?.REF).toBe(
      `\${{ env.IMAGE }}@\${{ steps.build.outputs.digest }}`
    );
  });

  test('the pull request run proves the old bun run -e probe passes with no backend running', () => {
    const names = workflowSteps('check-images').map((s) => s.name);
    const proofIndex = names.indexOf(OLD_PROBE_PROOF_STEP);
    expect(proofIndex, `check-images has no "${OLD_PROBE_PROOF_STEP}" step`).toBeGreaterThan(
      names.indexOf(BACKEND_BOOT_STEP)
    );
    const proof = workflowSteps('check-images')[proofIndex];
    expect(proof?.if).toBe("matrix.image == 'backend'");
    expect(proof?.run).toContain("{{index .Config.Healthcheck.Test 3}}' vroom-backend:check");
    expect(proof?.run).toContain('--health-cmd "bun run -e \\"$probe\\""');
    expect(proof?.run).toContain('--entrypoint sleep');
    expect(proof?.run).toContain('[ "$state" != running/healthy ]');
    expect(bootStep('check-images')?.run).toContain('[ "$state" != running/unhealthy ]');
  });

  test('the publish run boots the image before it records the digest that gets tagged', () => {
    const names = workflowSteps('build-images').map((s) => s.name);
    const boot = names.indexOf(BACKEND_BOOT_STEP);
    expect(boot).toBeGreaterThan(names.indexOf('Build and push by digest'));
    expect(boot).toBeLessThan(names.indexOf('Record the digest'));
  });
});

const BOOT_GATE_TOOLS = ['bash', 'curl', 'jq', 'openssl', 'timeout', 'bun'];
const missingBootGateTools = BOOT_GATE_TOOLS.filter((tool) => !Bun.which(tool));
const bootGateSkipNote =
  missingBootGateTools.length > 0
    ? ` (skipped: ${missingBootGateTools.join(', ')} not on PATH)`
    : '';
const gateTest = test.skipIf(missingBootGateTools.length > 0);

describe(`the backend boot gate run against a stand-in backend${bootGateSkipNote}`, () => {
  const OK = JSON.stringify({ status: 'ok' });

  gateTest('passes a backend whose /health answers 200 with status ok', async () => {
    const gate = await runBootGate(backendHealthcheck(), 200, OK);
    expect(gate.exitCode, gate.output).toBe(0);
  });

  gateTest.each([
    [202, OK],
    [200, JSON.stringify({ status: 'starting' })],
    [200, 'ok'],
  ])('rejects /health answering %i with %s', async (status, body) => {
    const gate = await runBootGate(backendHealthcheck(), status, body);
    expect(gate.exitCode).toBe(1);
    expect(gate.output).toContain(`/health must answer 200 with status ok, got ${status}`);
  });

  gateTest('rejects a backend that never turns healthy', async () => {
    const gate = await runBootGate(backendHealthcheck(), 503, '{"status":"unavailable"}');
    expect(gate.exitCode).toBe(1);
    expect(gate.output).toContain('never passed its healthcheck: running/unhealthy');
  });

  gateTest(
    'rejects the old bun run -e healthcheck, which reports a dead backend as healthy',
    async () => {
      const [runtime, ...args] = backendHealthcheck();
      const gate = await runBootGate([runtime, 'run', ...args], 200, OK);
      expect(gate.exitCode).toBe(1);
      expect(gate.output).toContain(
        'The healthcheck reports running/healthy with no backend running, so it cannot catch a dead one'
      );
    }
  );
});

const RUNTIME_MODULES_RUN = /^RUN (bun scripts\/runtime-modules\.ts (?:.*\\\n)*.*)$/m;
const STAGED_MODULES_COPY = /^COPY --from=builder (\S+)\/node_modules \.\/node_modules$/m;
const UNBUNDLED_ROOTS = ['tesseract.js', '@tesseract.js-data/eng'];
const BUNDLED_DEPENDENCIES = [
  '@googleapis/drive',
  '@googleapis/sheets',
  'google-auth-library',
  '@aws-sdk/client-s3',
  'csv-parse',
  'drizzle-orm',
  'hono',
  'zod',
];
const LEGACY_BUILDER_INSTRUCTIONS = new Set([
  'FROM',
  'WORKDIR',
  'COPY',
  'RUN',
  'ENV',
  'USER',
  'EXPOSE',
  'HEALTHCHECK',
  'ENTRYPOINT',
  'CMD',
]);
const BUILDKIT_ONLY_SYNTAX =
  /<<|--mount|--link|--chmod|--parents|--exclude|^#\s*(?:syntax|check)=/m;
const LOCKFILE_CHECK_STEP = 'Check the dependency scan read the backend lockfile';

type LockPackage = [
  string,
  string,
  { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }?,
];

function dockerStage(name: string): string {
  const stages = repoFile('backend/Dockerfile').split(/^(?=FROM )/m);
  return stages.find((stage) => stage.split('\n')[0]?.endsWith(` AS ${name}`)) ?? '';
}

function dockerInstructions(dockerfile: string): string[] {
  const instructions: string[] = [];
  let continued = false;
  for (const line of dockerfile.split('\n')) {
    if (!continued && line.trim() !== '' && !line.startsWith('#')) {
      instructions.push(line.split(' ')[0] ?? '');
    }
    continued = line.endsWith('\\');
  }
  return instructions;
}

function stagedModulesDir(): string {
  return dockerStage('production').match(STAGED_MODULES_COPY)?.[1] ?? '';
}

function runtimeModulesRun(): string {
  const run = dockerStage('builder').match(RUNTIME_MODULES_RUN)?.[1] ?? '';
  expect(run, 'the builder stage runs bun scripts/runtime-modules.ts').not.toBe('');
  return run;
}

async function runModulesStep(
  builder: string,
  staging: string
): Promise<{ exitCode: number; output: string }> {
  const staged = stagedModulesDir();
  const run = runtimeModulesRun()
    .split(/(\s+)/)
    .map((word) =>
      word === staged || word.startsWith(`${staged}/`) ? staging + word.slice(staged.length) : word
    )
    .join('');
  const step = Bun.spawn(['bash', '-ec', run], { cwd: builder, stdout: 'pipe', stderr: 'pipe' });
  const [exitCode, stdout, stderr] = await Promise.all([
    step.exited,
    new Response(step.stdout).text(),
    new Response(step.stderr).text(),
  ]);
  return { exitCode, output: stdout + stderr };
}

function builderContext(root: string, name: string, nodeModules: string): string {
  const builder = join(root, name);
  mkdirSync(builder);
  symlinkSync(join(REPO_ROOT, 'backend', 'scripts'), join(builder, 'scripts'));
  symlinkSync(nodeModules, join(builder, 'node_modules'));
  return builder;
}

function packageNames(nodeModules: string): string[] {
  if (!existsSync(nodeModules)) return [];
  return readdirSync(nodeModules).flatMap((entry) =>
    entry.startsWith('@')
      ? readdirSync(join(nodeModules, entry)).map((pkg) => `${entry}/${pkg}`)
      : [entry]
  );
}

function shippedPackages(nodeModules: string, prefix = ''): string[] {
  return packageNames(nodeModules).flatMap((name) => {
    const dir = join(nodeModules, name);
    const path = `${prefix}${name}`;
    const own = existsSync(join(dir, 'package.json')) ? [path] : [];
    return [...own, ...shippedPackages(join(dir, 'node_modules'), `${path}/node_modules/`)];
  });
}

function lockedClosure(): string[] {
  const lock = Bun.JSONC.parse(repoFile('backend/bun.lock')) as {
    packages: Record<string, LockPackage>;
  };
  const resolve = (name: string, from: string[]): string[] | undefined => {
    for (let depth = from.length; depth >= 0; depth--) {
      const chain = [...from.slice(0, depth), name];
      if (chain.join('/') in lock.packages) return chain;
    }
    return undefined;
  };
  const closure = new Map<string, string[]>();
  const pending = UNBUNDLED_ROOTS.map((name) => resolve(name, []));
  for (let chain = pending.pop(); chain; chain = pending.pop()) {
    const key = chain.join('/');
    if (closure.has(key)) continue;
    closure.set(key, chain);
    const meta = lock.packages[key]?.[2] ?? {};
    const deps = Object.keys({ ...meta.dependencies, ...meta.optionalDependencies });
    pending.push(...deps.map((dep) => resolve(dep, chain)));
  }
  return [...closure.values()].map((chain) => chain.join('/node_modules/')).sort();
}

describe('the backend image ships only the modules its bundle loads', () => {
  const OK = JSON.stringify({ status: 'ok' });
  let root = '';
  let app = '';

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'image-modules-'));
    const builder = builderContext(root, 'builder', join(REPO_ROOT, 'backend', 'node_modules'));
    const staging = join(root, 'staging');
    const step = await runModulesStep(builder, staging);
    expect(step.exitCode, step.output).toBe(0);
    app = join(root, 'app');
    mkdirSync(app);
    renameSync(join(staging, 'node_modules'), join(app, 'node_modules'));
  }, SETUP_TIMEOUT_MS);

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test('the production stage installs nothing and copies in only the bundles, migrations and unbundled modules', () => {
    const production = dockerStage('production');
    expect(production).not.toMatch(/\bbun (?:install|add|i)\b/);
    expect(production).toMatch(/^COPY --chown=bun:bun package\.json \.\/$/m);
    expect(matches(production, /^COPY --from=builder (.+)$/gm)).toEqual([
      `${stagedModulesDir()}/node_modules ./node_modules`,
      '/app/dist ./dist',
      '/app/drizzle ./drizzle',
      '/app/drizzle-pg ./drizzle-pg',
    ]);
  });

  test('the modules are staged in a fresh directory outside the copied build context', () => {
    const staging = stagedModulesDir();
    expect(staging).toMatch(/^\/[^/]+$/);
    expect(dockerStage('builder')).toMatch(/^WORKDIR \/app$/m);
    expect(staging.startsWith('/app')).toBe(false);
    expect(runtimeModulesRun().startsWith(`bun scripts/runtime-modules.ts ${staging} &&`)).toBe(
      true
    );
  });

  test('the Dockerfile parses on the legacy builder that Docker 20.10 runs by default', () => {
    const dockerfile = repoFile('backend/Dockerfile');
    expect(dockerfile).not.toMatch(BUILDKIT_ONLY_SYNTAX);
    for (const instruction of dockerInstructions(dockerfile)) {
      expect(LEGACY_BUILDER_INSTRUCTIONS).toContain(instruction);
    }
  });

  test('the image modules are exactly the locked tesseract closure, nested packages included', () => {
    const expected = lockedClosure();
    expect(expected).toEqual(expect.arrayContaining(['tesseract.js-core', 'zlibjs', 'whatwg-url']));
    for (const bundled of BUNDLED_DEPENDENCIES) expect(expected).not.toContain(bundled);
    expect(shippedPackages(join(app, 'node_modules')).sort()).toEqual(expected);
  });

  test('the image modules keep the tesseract deletions', () => {
    const core = readdirSync(join(app, 'node_modules', 'tesseract.js-core'));
    expect(core.filter((file) => file.endsWith('.wasm.js'))).toEqual([]);
    expect(core.filter((file) => file.endsWith('.wasm')).length).toBeGreaterThan(0);
    const eng = join(app, 'node_modules', '@tesseract.js-data', 'eng');
    expect(existsSync(join(eng, '4.0.0'))).toBe(false);
    expect(existsSync(join(eng, '4.0.0_best_int', 'eng.traineddata.gz'))).toBe(true);
  });

  test('the module step fails the build when a module it needs is not installed', async () => {
    const empty = join(root, 'empty-node-modules');
    mkdirSync(empty);
    const builder = builderContext(root, 'empty-builder', empty);
    const step = await runModulesStep(builder, join(root, 'empty-staging'));
    expect(step.exitCode).not.toBe(0);
    expect(step.output).toContain('is not installed');
  });

  test('the module step fails the build rather than add to a staging directory that already exists', async () => {
    const builder = builderContext(
      root,
      'stale-builder',
      join(REPO_ROOT, 'backend', 'node_modules')
    );
    const staging = join(root, 'stale-staging');
    mkdirSync(join(staging, 'node_modules', 'extra-package'), { recursive: true });
    writeFileSync(join(staging, 'node_modules', 'extra-package', 'package.json'), '{}');
    const step = await runModulesStep(builder, staging);
    expect(step.exitCode).not.toBe(0);
    expect(step.output).toContain('EEXIST');
  });

  gateTest('the boot gate passes an image whose modules start a tesseract eng worker', async () => {
    const gate = await runBootGate(backendHealthcheck(), 200, OK, app);
    expect(gate.exitCode, gate.output).toBe(0);
  });

  gateTest(
    'the boot gate rejects an image whose modules cannot start a tesseract eng worker',
    async () => {
      const broken = join(root, 'broken');
      cpSync(app, broken, {
        recursive: true,
        filter: (path) => !path.endsWith(`${sep}tesseract.js-core`),
      });
      const gate = await runBootGate(backendHealthcheck(), 200, OK, broken);
      expect(gate.exitCode).toBe(1);
      expect(gate.output).toContain('cannot start a tesseract eng worker');
    }
  );
});

describe('CI keeps the backend image honest now that dist/ inlines its dependencies', () => {
  const dependencyScan = (job: string) =>
    workflowSteps(job).find((step) => step.with?.output === 'backend-dependencies.json');
  const lockfileCheck = (job: string) =>
    workflowSteps(job).find((step) => step.name === LOCKFILE_CHECK_STEP);

  test.each([
    ['check-images', 'HIGH,CRITICAL', '0'],
    ['build-images', 'CRITICAL', '1'],
  ])('%s scans the locked backend dependencies that dist/ bundles', (job, severity, exitCode) => {
    const scan = dependencyScan(job);
    expect(scan?.if).toBe("matrix.image == 'backend'");
    expect(scan?.uses).toStartWith('aquasecurity/trivy-action@');
    expect(scan?.with).toMatchObject({
      'scan-ref': './backend',
      scanners: 'vuln',
      severity,
      'ignore-unfixed': true,
      'list-all-pkgs': true,
      format: 'json',
      output: 'backend-dependencies.json',
      'exit-code': exitCode,
    });
    const names = workflowSteps(job).map((step) => step.name);
    expect(names.indexOf(LOCKFILE_CHECK_STEP)).toBe(names.indexOf(scan?.name) + 1);
    expect(lockfileCheck(job)?.if).toBe("matrix.image == 'backend'");
    expect(lockfileCheck(job)?.run).toContain('backend-dependencies.json');
  });

  test('the release gate fails before it records the digest that gets tagged', () => {
    const names = workflowSteps('build-images').map((step) => step.name);
    expect(names.indexOf(LOCKFILE_CHECK_STEP)).toBeLessThan(names.indexOf('Record the digest'));
    expect(names.indexOf(LOCKFILE_CHECK_STEP)).toBeGreaterThan(
      names.indexOf('Build and push by digest')
    );
  });

  test('the release run publishes fixable high and critical lockfile findings before the gate', () => {
    const steps = workflowSteps('build-images');
    const imageScan = steps.find((step) => step.name === 'Scan the image');
    const sarifScan = steps.find((step) => step.with?.output === 'trivy-lockfile.sarif');
    expect(sarifScan?.if).toBe("matrix.image == 'backend'");
    expect(sarifScan?.uses).toBe(imageScan?.uses ?? '');
    expect(sarifScan?.with).toEqual({
      'scan-type': 'fs',
      'scan-ref': 'backend',
      format: 'sarif',
      output: 'trivy-lockfile.sarif',
      severity: 'HIGH,CRITICAL',
      'limit-severities-for-sarif': true,
      'ignore-unfixed': true,
      'skip-setup-trivy': true,
    });
    const upload = steps.find((step) => step.with?.sarif_file === 'trivy-lockfile.sarif');
    expect(upload?.if).toBe("matrix.image == 'backend'");
    expect(upload?.uses).toBe('github/codeql-action/upload-sarif@v4');
    expect(upload?.with?.category).toBe(`lockfile-backend-\${{ matrix.arch }}`);
    const sarifAt = steps.indexOf(sarifScan as WorkflowStep);
    const uploadAt = steps.indexOf(upload as WorkflowStep);
    expect(sarifAt).toBeGreaterThan(-1);
    expect(uploadAt).toBe(sarifAt + 1);
    const gateAt = steps.findIndex((step) => step.with?.output === 'backend-dependencies.json');
    expect(gateAt).toBe(uploadAt + 1);
  });

  test('the weekly refresh lists fixable high and critical lockfile findings after the image ones', () => {
    const steps = workflowSteps('refresh', '.github/workflows/image-refresh.yml');
    const imageListing = steps.findIndex(
      (step) => step.name === 'List fixable high and critical findings'
    );
    expect(imageListing).toBeGreaterThan(-1);
    const lockfileListing = steps[imageListing + 1];
    expect(lockfileListing?.uses).toBe(steps[imageListing]?.uses ?? '');
    expect(lockfileListing?.with).toEqual({
      'scan-type': 'fs',
      'scan-ref': 'backend',
      severity: 'HIGH,CRITICAL',
      'ignore-unfixed': true,
      'skip-setup-trivy': true,
    });
  });

  test('the pull request and release runs check the scan read the lockfile the same way', () => {
    expect(lockfileCheck('check-images')?.run).toBe(lockfileCheck('build-images')?.run ?? '');
  });

  test('a pull request measures the amd64 image size of its base commit too', () => {
    const steps = workflowSteps('check-images');
    const base = steps.find((step) => step.with?.tags === 'vroom-backend:base');
    expect(base?.with).toMatchObject({
      context: './base/backend',
      file: './base/backend/Dockerfile',
      platforms: 'linux/amd64',
      load: true,
    });
    const checkout = steps.find((step) => step.with?.path === 'base');
    expect(checkout?.with?.ref).toBe(`\${{ github.event.pull_request.base.sha }}`);
    const compare = steps.find(
      (step) => step.name === 'Compare the image size with the base commit'
    );
    expect(compare?.run).toContain("docker image inspect -f '{{.Size}}' vroom-backend:base");
    expect(compare?.run).toContain("docker image inspect -f '{{.Size}}' vroom-backend:check");
    const pullRequestOnly = "matrix.image == 'backend' && github.event_name == 'pull_request'";
    for (const step of [checkout, base, compare]) expect(step?.if).toBe(pullRequestOnly);
  });

  test('a change to the module script rebuilds the images on its pull request', () => {
    const detect = workflowSteps('changes').find((step) => step.run?.includes('images=true'));
    const pattern = detect?.run?.match(/grep -qE '([^']+)'/)?.[1] ?? '';
    expect(pattern).not.toBe('');
    expect('backend/scripts/runtime-modules.ts').toMatch(new RegExp(pattern));
    expect('backend/Dockerfile').toMatch(new RegExp(pattern));
  });
});

describe('the frontend image runs the Node CI tests', () => {
  const nvmrcMajor = () => repoFile('.nvmrc').trim().split('.')[0];
  const nodeBaseTags = () => matches(repoFile('frontend/Dockerfile'), /^FROM node:(\S+)/gm);

  test('every node stage in frontend/Dockerfile is on the .nvmrc major', () => {
    const tags = nodeBaseTags();
    expect(tags.length).toBe(2);
    for (const tag of tags) {
      expect(
        tag,
        'every CI job builds and tests the frontend on the Node in .nvmrc; an image on another ' +
          'major ships a runtime CI never ran'
      ).toMatch(new RegExp(`^${nvmrcMajor()}(?:\\.\\d+)*-alpine$`));
    }
  });

  test('the frontend engines range accepts the .nvmrc Node', () => {
    const nvmrcFloor = [...repoFile('.nvmrc').trim().split('.'), '0', '0'].slice(0, 3).join('.');
    const engines = JSON.parse(repoFile('frontend/package.json')).engines?.node;
    expect(typeof engines).toBe('string');
    expect(Bun.semver.satisfies(nvmrcFloor, engines)).toBe(true);
  });

  test('every CI setup-node step reads .nvmrc', () => {
    const workflows = readdirSync(join(REPO_ROOT, '.github/workflows'))
      .filter((file) => file.endsWith('.yml'))
      .map((file) => `.github/workflows/${file}`);
    let setupCount = 0;
    for (const workflow of workflows) {
      const text = repoFile(workflow);
      const setups = text.match(/uses: actions\/setup-node@/g) ?? [];
      const fromNvmrc = text.match(/node-version-file: \.nvmrc/g) ?? [];
      setupCount += setups.length;
      expect(fromNvmrc.length, `${workflow} has a setup-node step that ignores .nvmrc`).toBe(
        setups.length
      );
      expect(text).not.toMatch(/^\s*node-version:/m);
    }
    expect(setupCount).toBeGreaterThan(0);
  });

  test('dependabot never proposes a new node major for the image alone', () => {
    const docker = repoFile('.github/dependabot.yml').split('package-ecosystem: "docker"')[1] ?? '';
    expect(docker).toMatch(
      /- dependency-name: "node"\n\s+update-types: \["version-update:semver-major"\]/
    );
  });
});

describe('the backend image and every CI job run the Bun in .github/.bun-version', () => {
  const bunVersion = () => repoFile('.github/.bun-version').trim();
  const workflowFiles = () =>
    readdirSync(join(REPO_ROOT, '.github/workflows'))
      .filter((file) => file.endsWith('.yml'))
      .map((file) => `.github/workflows/${file}`);

  test('.github/.bun-version pins one exact Bun release', () => {
    expect(bunVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test('every oven/bun stage in backend/Dockerfile is on the .github/.bun-version release', () => {
    const tags = matches(repoFile('backend/Dockerfile'), /^FROM oven\/bun:(\S+)/gm);
    expect(tags).toEqual([bunVersion(), `${bunVersion()}-alpine`]);
  });

  test('the lowest bun-types the backend allows is the .github/.bun-version release', () => {
    const range = JSON.parse(repoFile('backend/package.json')).devDependencies?.['bun-types'];
    const floor = String(range).match(/^[\^~]?(\d+\.\d+\.\d+)$/)?.[1];
    expect(floor, `bun-types range ${range} must be ^X.Y.Z, ~X.Y.Z or X.Y.Z`).toBeDefined();
    expect(
      floor,
      'bun-types newer than the runtime lets the type-checker accept Bun APIs the runtime lacks'
    ).toBe(bunVersion());
  });

  test('the bun-types the lockfile resolves is the .github/.bun-version release', () => {
    const resolved = matches(
      repoFile('backend/bun.lock'),
      /^\s*"(?:[^"]*\/)?bun-types": \["bun-types@([^"]+)"/gm
    );
    expect(resolved.length).toBeGreaterThan(0);
    for (const version of resolved) {
      expect(
        version,
        'CI type-checks against the locked bun-types, so they must match the Bun CI runs'
      ).toBe(bunVersion());
    }
  });

  test('every CI setup-bun step reads .github/.bun-version', () => {
    const setups = workflowFiles().flatMap((workflow) => {
      const text = repoFile(workflow);
      expect(text, `${workflow} pins a literal bun-version`).not.toMatch(/^\s*bun-version:/m);
      return setupBunSteps(workflow, Bun.YAML.parse(text) as ServiceWorkflow);
    });
    expect(setups.length).toBeGreaterThan(0);
    for (const { where, inputs } of setups) {
      expect(inputs, `${where}: setup-bun must read .github/.bun-version`).toEqual({
        'bun-version-file': '.github/.bun-version',
      });
    }
  });

  test('dependabot proposes Bun minors and patches, never a new major, for the image and the types', () => {
    const majorOnly = (name: string) => [
      { 'dependency-name': name, 'update-types': ['version-update:semver-major'] },
    ];
    expect(dependabotIgnores('docker', 'oven/bun')).toEqual(majorOnly('oven/bun'));
    expect(dependabotIgnores('bun', 'bun-types')).toEqual(majorOnly('bun-types'));
  });
});

type DependabotIgnore = { 'dependency-name'?: string } & Record<string, unknown>;
type DependabotConfig = {
  updates: { 'package-ecosystem': string; ignore?: DependabotIgnore[] }[];
};

function dependabotIgnores(ecosystem: string, dependency: string): DependabotIgnore[] {
  const { updates } = Bun.YAML.parse(repoFile('.github/dependabot.yml')) as DependabotConfig;
  const entries = updates.filter((update) => update['package-ecosystem'] === ecosystem);
  expect(entries, `dependabot.yml needs one ${ecosystem} ecosystem`).toHaveLength(1);
  return (entries[0]?.ignore ?? []).filter((ignore) => ignore['dependency-name'] === dependency);
}

function setupBunSteps(
  workflow: string,
  { jobs }: ServiceWorkflow
): { where: string; inputs: unknown }[] {
  return Object.entries(jobs ?? {}).flatMap(([job, { steps }]) =>
    (steps ?? [])
      .filter((step) => step.uses?.startsWith('oven-sh/setup-bun@'))
      .map((step) => ({ where: `${workflow} ${job}`, inputs: step.with }))
  );
}

describe('the CI jobs that boot the real backend cache their installs like their sibling jobs', () => {
  const CACHED_JOBS = ['web-vitals', 'accessibility'];
  const jobSteps = (job: string) => serviceWorkflow().jobs[job]?.steps ?? [];
  const stepUsing = (steps: ServiceStep[], action: string) =>
    steps.find((step) => step.uses?.startsWith(action));
  const cacheOf = (steps: ServiceStep[], path: string) =>
    steps.findIndex((step) => step.uses?.startsWith('actions/cache@') && step.with?.path === path);
  const runIndex = (steps: ServiceStep[], command: RegExp) =>
    steps.findIndex((step) => command.test(step.run ?? ''));
  const PLAYWRIGHT_INSTALL = /npx playwright install/;

  test.each(CACHED_JOBS)('%s restores npm from the setup-node cache', (job) => {
    const reference = stepUsing(jobSteps('frontend-checks'), 'actions/setup-node@');
    expect(reference?.with?.cache).toBe('npm');
    const setup = stepUsing(jobSteps(job), 'actions/setup-node@');
    expect(setup?.uses).toBe(reference?.uses);
    expect(setup?.with).toEqual(reference?.with);
  });

  test.each(CACHED_JOBS)('%s restores the Bun install cache before bun install', (job) => {
    const referenceSteps = jobSteps('backend-test');
    const reference = referenceSteps[cacheOf(referenceSteps, '~/.bun/install/cache')];
    expect(reference).toBeDefined();
    const steps = jobSteps(job);
    const cache = cacheOf(steps, '~/.bun/install/cache');
    expect(cache, `${job} has no ~/.bun/install/cache step`).toBeGreaterThanOrEqual(0);
    expect(steps[cache]?.uses).toBe(reference?.uses);
    expect(steps[cache]?.with).toEqual(reference?.with);
    expect(cache).toBeLessThan(runIndex(steps, /bun install/));
  });

  test.each(CACHED_JOBS)(
    '%s restores Playwright browsers and installs only the system libraries on a hit',
    (job) => {
      const referenceSteps = jobSteps('frontend-e2e');
      const reference = referenceSteps[cacheOf(referenceSteps, '~/.cache/ms-playwright')];
      const referenceInstall = referenceSteps[runIndex(referenceSteps, PLAYWRIGHT_INSTALL)];
      expect(reference?.id).toBe('playwright-cache');
      const steps = jobSteps(job);
      const cache = cacheOf(steps, '~/.cache/ms-playwright');
      expect(cache, `${job} has no ~/.cache/ms-playwright step`).toBeGreaterThanOrEqual(0);
      expect(steps[cache]?.id).toBe(reference?.id);
      expect(steps[cache]?.uses).toBe(reference?.uses);
      expect(steps[cache]?.with).toEqual(reference?.with);
      const install = runIndex(steps, PLAYWRIGHT_INSTALL);
      expect(cache).toBeLessThan(install);
      expect(steps[install]?.env).toEqual(referenceInstall?.env);
      expect(steps[install]?.run).toBe(referenceInstall?.run);
    }
  );
});
