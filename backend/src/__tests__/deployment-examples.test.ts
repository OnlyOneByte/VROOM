import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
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

function repoFile(relative: string): string {
  return readFileSync(join(REPO_ROOT, relative), 'utf8');
}

function matches(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map((match) => match[1]);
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
    const drill = repoFile('docs/deployment.md').split('### Restore drill')[1].split('```')[1];
    const runs = drill.split('docker run').slice(1);
    expect(runs).toHaveLength(2);
    for (const run of runs) expect(run).toContain('--user "$(id -u):$(id -g)"');
    expect(runs[1]).not.toContain('--env-file');
    expect(runs[1]).toContain('-p 127.0.0.1:');
  });
});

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

type WorkflowStep = {
  name?: string;
  if?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type WorkflowJob = { if?: string; steps?: WorkflowStep[] };
type StepResult = { code: number; output: string };

const WORKFLOW = '.github/workflows/ci-cd.yml';
const expression = (path: string) => `\${{ ${path} }}`;
const REPOSITORY_EXPRESSION = expression('github.repository');

function parsedWorkflow(): { env?: Record<string, string>; jobs: Record<string, WorkflowJob> } {
  return parseYaml(repoFile(WORKFLOW));
}

function workflowJob(name: string): WorkflowJob {
  const job = parsedWorkflow().jobs[name];
  expect(job, `${WORKFLOW} has no ${name} job`).toBeTruthy();
  return job;
}

function stepIndex(job: WorkflowJob, name: string): number {
  return (job.steps ?? []).findIndex((step) => step.name === name);
}

function stepNamed(job: WorkflowJob, name: string): WorkflowStep {
  const step = job.steps?.[stepIndex(job, name)];
  expect(step?.run, `no "${name}" run step`).toBeTruthy();
  return step ?? {};
}

async function runStep(
  step: WorkflowStep,
  env: Record<string, string>,
  cwd: string
): Promise<StepResult> {
  const proc = Bun.spawn(['bash', '-e', '-c', step.run ?? 'exit 99'], {
    cwd,
    env: { PATH: process.env.PATH ?? '', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, output: stdout + stderr };
}

describe('the release image build', () => {
  const TAG_CHECK = 'Check the release tag matches package.json';
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vroom-tag-check-'));
    mkdirSync(join(dir, 'backend'));
    mkdirSync(join(dir, 'frontend'));
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const checkTag = (tag: string, backend: string, frontend: string) => {
    writeFileSync(join(dir, 'backend/package.json'), JSON.stringify({ version: backend }));
    writeFileSync(join(dir, 'frontend/package.json'), JSON.stringify({ version: frontend }));
    return runStep(stepNamed(workflowJob('build-images'), TAG_CHECK), { TAG: tag }, dir);
  };

  test('checks the tag on a release, before anything is built or pushed', () => {
    const job = workflowJob('build-images');
    const step = stepNamed(job, TAG_CHECK);
    expect(step.if).toBe("github.event_name == 'release'");
    expect(step.env?.TAG).toBe(expression('github.event.release.tag_name'));
    const at = stepIndex(job, TAG_CHECK);
    expect(at).toBeLessThan(stepIndex(job, 'Log in to GitHub Container Registry'));
    expect(at).toBeLessThan(stepIndex(job, 'Build and push by digest'));
  });

  test('passes when the tag is v plus both package.json versions', async () => {
    expect((await checkTag('v1.2.3', '1.2.3', '1.2.3')).code).toBe(0);
    expect((await checkTag('v1.3.0-rc.1', '1.3.0-rc.1', '1.3.0-rc.1')).code).toBe(0);
  });

  test.each([
    ['v1.2.4', '1.2.3', '1.2.3', 'does not match backend/package.json'],
    ['v1.2.3', '1.2.3', '1.2.2', 'frontend/package.json is at 1.2.2'],
    ['v1.2.2', '1.2.3', '1.2.2', 'frontend/package.json is at 1.2.2'],
    ['1.2.3', '1.2.3', '1.2.3', 'does not match backend/package.json'],
    ['v1.3.0', '1.3.0-rc.1', '1.3.0-rc.1', 'does not match backend/package.json'],
    ['v1.2.3+build.7', '1.2.3+build.7', '1.2.3+build.7', 'build metadata'],
  ])(
    'fails tag %s against backend %s and frontend %s, saying "%s"',
    async (tag, backend, frontend, message) => {
      const result = await checkTag(tag, backend, frontend);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain('::error::');
      expect(result.output).toContain(message);
    }
  );
});

const DIGEST = {
  backend: `sha256:${'b'.repeat(64)}`,
  frontend: `sha256:${'f'.repeat(64)}`,
};
const PUBLISHED_NAME = {
  backend: 'ghcr.io/onlyonebyte/vroom/backend',
  frontend: 'ghcr.io/onlyonebyte/vroom/frontend',
};
const RECORD = 'Record the published image';
const PUBLISHED_DIR = `${expression('runner.temp')}/published`;
const FAKE_DOCKER =
  'docker() { echo "$*" > "$RUNNER_TEMP/docker-args"; cat "$RUNNER_TEMP/manifest.json"; }\n';

describe('the published image record', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vroom-publish-'));
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const record = (manifest: unknown) => {
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    rmSync(join(dir, 'published'), { recursive: true, force: true });
    return runStep(
      { run: FAKE_DOCKER + stepNamed(workflowJob('publish-images'), RECORD).run },
      {
        RUNNER_TEMP: dir,
        IMAGE: PUBLISHED_NAME.backend,
        IMAGE_KEY: 'backend',
        TAG: '1.2.3',
      },
      dir
    );
  };

  test('runs on a release, after the multi-arch tags exist, with the metadata version', () => {
    const job = workflowJob('publish-images');
    const step = stepNamed(job, RECORD);
    expect(step.if).toBe("github.event_name == 'release'");
    expect(step.env?.TAG).toBe(expression('steps.meta.outputs.version'));
    expect(step.env?.IMAGE_KEY).toBe(expression('matrix.image'));
    expect(stepIndex(job, RECORD)).toBeGreaterThan(stepIndex(job, 'Create the multi-arch tags'));
    const upload = job.steps?.[stepIndex(job, 'Upload the published image record')];
    expect(upload?.if).toBe("github.event_name == 'release'");
    expect(upload?.with).toMatchObject({
      name: `published-${expression('matrix.image')}`,
      path: `${PUBLISHED_DIR}/${expression('matrix.image')}.json`,
      'if-no-files-found': 'error',
    });
  });

  test('records the multi-arch manifest digest of the versioned tag', async () => {
    const result = await record({ schemaVersion: 2, digest: DIGEST.backend, manifests: [] });
    expect(result.code).toBe(0);
    expect(readFileSync(join(dir, 'docker-args'), 'utf8')).toStartWith(
      `buildx imagetools inspect ${PUBLISHED_NAME.backend}:1.2.3 `
    );
    expect(JSON.parse(readFileSync(join(dir, 'published/backend.json'), 'utf8'))).toEqual({
      name: PUBLISHED_NAME.backend,
      tag: '1.2.3',
      digest: DIGEST.backend,
    });
  });

  test('fails when the manifest has no digest', async () => {
    const result = await record({ schemaVersion: 2, manifests: [] });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('::error::');
  });
});

describe('the deploy job', () => {
  const WEBHOOK = 'Trigger deployment webhook';
  const received: unknown[] = [];
  let respond: () => Response | Promise<Response> = () => new Response('ok');
  let server: ReturnType<typeof Bun.serve>;
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vroom-deploy-'));
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        received.push(await request.json());
        return respond();
      },
    });
  });

  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const writeRecords = (frontendTag = '1.2.3') => {
    mkdirSync(join(dir, 'published'), { recursive: true });
    for (const [image, tag] of [
      ['backend', '1.2.3'],
      ['frontend', frontendTag],
    ] as const) {
      writeFileSync(
        join(dir, `published/${image}.json`),
        JSON.stringify({ name: PUBLISHED_NAME[image], tag, digest: DIGEST[image] })
      );
    }
  };

  const webhookScript = () => stepNamed(workflowJob('deploy'), WEBHOOK).run ?? '';

  const triggerDeploy = (url: string, script = webhookScript(), frontendTag = '1.2.3') => {
    writeRecords(frontendTag);
    return runStep(
      { run: script },
      {
        PUBLISHED: join(dir, 'published'),
        DEPLOY_WEBHOOK_URL: url,
        REPOSITORY: 'OnlyOneByte/VROOM',
        REF_NAME: 'v1.2.3',
        COMMIT: 'abc123',
        ACTOR: 'releaser',
      },
      dir
    );
  };

  const deployOnce = (response: () => Response | Promise<Response>) => {
    respond = response;
    received.length = 0;
    return triggerDeploy(server.url.href);
  };

  test('runs on a full release and never on a pre-release', () => {
    expect(workflowJob('deploy').if).toBe(
      "github.event_name == 'release' && !github.event.release.prerelease"
    );
  });

  test('reads the records publish-images uploaded', () => {
    const job = workflowJob('deploy');
    const download = job.steps?.find((step) => step.uses?.startsWith('actions/download-artifact'));
    expect(download?.with).toMatchObject({
      path: PUBLISHED_DIR,
      pattern: 'published-*',
      'merge-multiple': true,
    });
    expect(stepIndex(job, download?.name ?? '')).toBeLessThan(stepIndex(job, WEBHOOK));
    expect(stepNamed(job, WEBHOOK).env?.PUBLISHED).toBe(PUBLISHED_DIR);
    expect(stepNamed(job, WEBHOOK).env?.DEPLOY_WEBHOOK_URL).toBe(
      expression('secrets.DEPLOY_WEBHOOK_URL')
    );
  });

  test('sends the existing fields plus the published tag and digests', async () => {
    const result = await deployOnce(() => new Response('ok'));
    expect(result.code).toBe(0);
    expect(received).toEqual([
      {
        event: 'deployment',
        repository: 'OnlyOneByte/VROOM',
        branch: 'v1.2.3',
        commit: 'abc123',
        actor: 'releaser',
        tag: '1.2.3',
        images: {
          backend: { name: PUBLISHED_NAME.backend, tag: '1.2.3', digest: DIGEST.backend },
          frontend: { name: PUBLISHED_NAME.frontend, tag: '1.2.3', digest: DIGEST.frontend },
        },
      },
    ]);
  });

  test('logs the lowercased versioned refs with their digests, never :latest', async () => {
    const result = await deployOnce(() => new Response('ok'));
    expect(result.output).toContain('Version: 1.2.3');
    expect(result.output).toContain(`Backend: ${PUBLISHED_NAME.backend}:1.2.3@${DIGEST.backend}`);
    expect(result.output).toContain(
      `Frontend: ${PUBLISHED_NAME.frontend}:1.2.3@${DIGEST.frontend}`
    );
    expect(result.output).toContain('🚀');
    expect(result.output).not.toContain(':latest');
  });

  test('refuses records published under different tags', async () => {
    received.length = 0;
    const result = await triggerDeploy(server.url.href, webhookScript(), '1.2.4');
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('::error::');
    expect(received).toHaveLength(0);
  });

  test('fails on a 4xx after one attempt, showing the body and no success line', async () => {
    const result = await deployOnce(() => new Response('rejected', { status: 403 }));
    expect(received).toHaveLength(1);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('rejected');
    expect(result.output).not.toContain('🚀');
  });

  test('fails on a 5xx', async () => {
    const result = await deployOnce(() => new Response('deploy failed', { status: 500 }));
    expect(received.length).toBeGreaterThanOrEqual(1);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('deploy failed');
    expect(result.output).not.toContain('🚀');
  }, 20_000);

  test('fails on a redirect, which is not a confirmed delivery', async () => {
    const result = await deployOnce(
      () => new Response(null, { status: 302, headers: { Location: '/other' } })
    );
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('HTTP 302');
    expect(result.output).not.toContain('🚀');
  });

  test('retries a refused connection and delivers once the webhook comes up', async () => {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const { port } = probe;
    probe.stop(true);
    const hits: unknown[] = [];
    const run = triggerDeploy(`http://127.0.0.1:${port}/`);
    await Bun.sleep(300);
    const late = Bun.serve({
      hostname: '127.0.0.1',
      port,
      async fetch(request) {
        hits.push(await request.json());
        return new Response('ok');
      },
    });
    try {
      const result = await run;
      expect(result.code).toBe(0);
      expect(hits).toHaveLength(1);
    } finally {
      late.stop(true);
    }
  }, 20_000);

  test('fails when the webhook never comes up', async () => {
    const closed = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const url = closed.url.href;
    closed.stop(true);
    const result = await triggerDeploy(url);
    expect(result.code).not.toBe(0);
    expect(result.output).not.toContain('🚀');
  }, 20_000);

  test('gives up on a webhook that never answers', async () => {
    const script = webhookScript();
    expect(script).toContain('--max-time 60');
    respond = () => new Promise<Response>(() => {});
    received.length = 0;
    const result = await triggerDeploy(
      server.url.href,
      script.replace('--max-time 60', '--max-time 1')
    );
    expect(result.code).not.toBe(0);
    expect(result.output).not.toContain('🚀');
  }, 20_000);

  test('skips with a notice when no webhook is configured', async () => {
    received.length = 0;
    const result = await triggerDeploy('');
    expect(result.code).toBe(0);
    expect(result.output).toContain('::notice::');
    expect(result.output).toContain(`Backend: ${PUBLISHED_NAME.backend}:1.2.3@${DIGEST.backend}`);
    expect(received).toHaveLength(0);
  });
});

test('every image name built from the repository is lowercased before use', () => {
  const workflow = parsedWorkflow();
  const named: string[] = [];
  const unlowered: string[] = [];
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      const fromRepository = Object.values(step.env ?? {}).some(
        (value) =>
          String(value).includes(`${REPOSITORY_EXPRESSION}/`) ||
          String(value).endsWith(`}}/${REPOSITORY_EXPRESSION}`)
      );
      if (!fromRepository) continue;
      named.push(`${jobName}: ${step.name}`);
      if (!step.run?.includes(',,}')) unlowered.push(`${jobName}: ${step.name}`);
    }
  }
  expect(named.length).toBeGreaterThanOrEqual(2);
  expect(
    unlowered,
    'a registry rejects an image name with capitals, and github.repository keeps the owner casing'
  ).toEqual([]);
  expect(
    Object.values(workflow.env ?? {}).filter((value) =>
      String(value).includes(REPOSITORY_EXPRESSION)
    ),
    'a workflow-level image name is never lowercased'
  ).toEqual([]);
});
