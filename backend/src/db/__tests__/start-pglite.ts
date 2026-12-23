import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';

export const STARTUP_ATTEMPTS = 3;
const CLOSE_WAIT_MS = 2_000;
const PG_MIGRATIONS = join(import.meta.dir, '../../../drizzle-pg');
const MAX_TEMPLATES = 4;

type Engine = Pick<PGlite, 'waitReady' | 'close'>;

export function isEngineCrash(error: unknown): boolean {
  return /access to a null reference/.test(String(error));
}

async function release(engine: Engine): Promise<void> {
  await Promise.race([engine.close(), Bun.sleep(CLOSE_WAIT_MS)]).catch(() => {});
}

export async function startPglite<T extends Engine = PGlite>(
  create: () => T = () => new PGlite() as unknown as T,
  onRetry: (attempt: number, error: unknown) => void = () => {}
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const engine = create();
    try {
      await engine.waitReady;
      return engine;
    } catch (error) {
      await release(engine);
      if (attempt >= STARTUP_ATTEMPTS || !isEngineCrash(error)) throw error;
      onRetry(attempt, error);
    }
  }
}

const dataDirs = new Map<string, Promise<Blob>>();

export async function buildDataDir(prepare: (engine: PGlite) => Promise<unknown>): Promise<Blob> {
  const engine = await startPglite();
  try {
    await prepare(engine);
    return await engine.dumpDataDir('none');
  } finally {
    await engine.close();
  }
}

export function rememberedDataDir(key: string, build: () => Promise<Blob>): Promise<Blob> {
  const remembered = dataDirs.get(key);
  if (remembered) return remembered;
  const pending = build().catch((error: unknown) => {
    if (dataDirs.get(key) === pending) dataDirs.delete(key);
    throw error;
  });
  dataDirs.set(key, pending);
  for (const oldest of dataDirs.keys()) {
    if (dataDirs.size <= MAX_TEMPLATES) break;
    dataDirs.delete(oldest);
  }
  return pending;
}

export function migrationInputsKey(folder: string): string {
  const files = [
    join('meta', '_journal.json'),
    ...readdirSync(folder)
      .filter((file) => file.endsWith('.sql'))
      .sort(),
  ];
  const contents = files.map((file) => `${file}\0${readFileSync(join(folder, file), 'utf-8')}`);
  return `${folder}\0${Bun.hash(contents.join('\0'))}`;
}

function cloneOf(loadDataDir: Blob): Promise<PGlite> {
  return startPglite(() => new PGlite({ loadDataDir }));
}

export async function freshPglite(): Promise<PGlite> {
  return cloneOf(await rememberedDataDir('empty', () => buildDataDir(async () => {})));
}

export async function migratedPglite(migrationsFolder = PG_MIGRATIONS): Promise<PGlite> {
  const dataDir = await rememberedDataDir(migrationInputsKey(migrationsFolder), () =>
    buildDataDir((engine) => migrate(drizzle(engine), { migrationsFolder }))
  );
  return cloneOf(dataDir);
}

export function pgliteScope() {
  let open: PGlite[] = [];
  const track = async (opening: Promise<PGlite>) => {
    const client = await opening;
    open.push(client);
    return client;
  };
  return {
    track,
    fresh: () => track(freshPglite()),
    migrated: (migrationsFolder?: string) => track(migratedPglite(migrationsFolder)),
    async closeAll() {
      const closing = open;
      open = [];
      await Promise.all(closing.map((client) => client.close()));
    },
  };
}

export type PgliteScope = ReturnType<typeof pgliteScope>;

export async function withPglites<T>(use: (pglites: PgliteScope) => Promise<T>): Promise<T> {
  const pglites = pgliteScope();
  try {
    return await use(pglites);
  } finally {
    await pglites.closeAll();
  }
}
