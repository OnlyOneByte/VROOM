import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';

export const STARTUP_ATTEMPTS = 3;
const CLOSE_WAIT_MS = 2_000;
const PG_MIGRATIONS = join(import.meta.dir, '../../../drizzle-pg');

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

export function dataDirTemplate(
  prepare: (engine: PGlite) => Promise<unknown>
): () => Promise<Blob> {
  let pending: Promise<Blob> | null = null;
  const build = async () => {
    const engine = await startPglite();
    try {
      await prepare(engine);
      return await engine.dumpDataDir('none');
    } finally {
      await engine.close();
    }
  };
  return () => {
    pending ??= build().catch((error: unknown) => {
      pending = null;
      throw error;
    });
    return pending;
  };
}

const emptyDataDir = dataDirTemplate(async () => {});
const migratedDataDir = dataDirTemplate((engine) =>
  migrate(drizzle(engine), { migrationsFolder: PG_MIGRATIONS })
);

async function cloneOf(template: () => Promise<Blob>): Promise<PGlite> {
  const loadDataDir = await template();
  return startPglite(() => new PGlite({ loadDataDir }));
}

export const freshPglite = () => cloneOf(emptyDataDir);
export const migratedPglite = () => cloneOf(migratedDataDir);
