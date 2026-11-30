import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { inArray } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../test-helpers/http-client';
import { TransactionRolledBackError } from '../async-sqlite';
import { users } from '../schema';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const IDS = ['cf-a', 'cf-b', 'cf-c'];
const user = (id: string) => ({ id, email: `${id}@x.test`, displayName: id });
const causeOf = (error: unknown) => (error as { cause?: unknown }).cause ?? error;

async function stored(): Promise<string[]> {
  const rows = await appContext()
    .asyncDb.select({ id: users.id })
    .from(users)
    .where(inArray(users.id, IDS));
  return rows.map((row) => row.id).sort();
}

describe('a statement that fails inside a transaction, on either database', () => {
  test('caught outside a nested transaction, it rolls the whole transaction back', async () => {
    const db = appContext().asyncDb;
    let next: unknown;
    const outcome = await db
      .transaction(async (tx) => {
        await tx.insert(users).values(user('cf-a'));
        await tx
          .insert(users)
          .values(user('cf-a'))
          .catch(() => undefined);
        next = await tx
          .insert(users)
          .values(user('cf-b'))
          .catch((e: unknown) => e);
      })
      .catch((e: unknown) => e);
    expect(causeOf(next)).toBeInstanceOf(TransactionRolledBackError);
    expect(outcome).toBeInstanceOf(TransactionRolledBackError);
    expect(await stored()).toEqual([]);
  });

  test('caught around a nested transaction, it undoes only that nested work', async () => {
    const db = appContext().asyncDb;
    await db.transaction(async (tx) => {
      await tx.insert(users).values(user('cf-a'));
      const failure = await db
        .transaction(async (inner) => {
          await inner.insert(users).values(user('cf-b'));
          await inner.insert(users).values(user('cf-a'));
        })
        .catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(TransactionRolledBackError);
      await tx.insert(users).values(user('cf-c'));
    });
    expect(await stored()).toEqual(['cf-a', 'cf-c']);
  });

  test('tx.transaction nests the same way as the app database transaction', async () => {
    const db = appContext().asyncDb;
    await db.transaction(async (tx) => {
      await tx.insert(users).values(user('cf-a'));
      await tx.transaction(async (inner) => {
        await inner.insert(users).values(user('cf-b'));
      });
      const failure = await tx
        .transaction(async (inner) => {
          await inner.insert(users).values(user('cf-c'));
          await inner.insert(users).values(user('cf-a'));
        })
        .catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(TransactionRolledBackError);
    });
    expect(await stored()).toEqual(['cf-a', 'cf-b']);
  });

  test('swallowed inside a nested transaction, the nested one rejects and the outer one goes on', async () => {
    const db = appContext().asyncDb;
    await db.transaction(async (tx) => {
      await tx.insert(users).values(user('cf-a'));
      const swallowed = await db
        .transaction(async (inner) => {
          await inner.insert(users).values(user('cf-b'));
          await inner
            .insert(users)
            .values(user('cf-a'))
            .catch(() => undefined);
        })
        .catch((e: unknown) => e);
      expect(swallowed).toBeInstanceOf(TransactionRolledBackError);
      await tx.insert(users).values(user('cf-c'));
    });
    expect(await stored()).toEqual(['cf-a', 'cf-c']);
  });
});
