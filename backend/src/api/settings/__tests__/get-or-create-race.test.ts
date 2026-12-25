import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { traceStatements } from '../../../db/statement-count';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function rowCount(table: 'user_preferences' | 'sync_state'): Promise<number> {
  const row = (await ctx.sql.get(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, [
    ctx.user.id,
  ])) as { n: number };
  return row.n;
}

const lastBegin = (sent: string[]) =>
  sent.reduce((last, text, index) => (/^begin\b/i.test(text) ? index : last), -1);

describe('lazy row creation under concurrency', () => {
  test('three concurrent first-time GET /settings all succeed', async () => {
    expect(await rowCount('user_preferences')).toBe(0);

    const responses = await Promise.all([
      ctx.authed('GET', '/api/v1/settings'),
      ctx.authed('GET', '/api/v1/settings'),
      ctx.authed('GET', '/api/v1/settings'),
    ]);

    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await rowCount('user_preferences')).toBe(1);
  });

  test('concurrent repos().preferences.getOrCreate returns one shared row', async () => {
    const rows = await Promise.all([
      repos().preferences.getOrCreate(ctx.user.id),
      repos().preferences.getOrCreate(ctx.user.id),
      repos().preferences.getOrCreate(ctx.user.id),
    ]);

    expect(await rowCount('user_preferences')).toBe(1);
    for (const row of rows) {
      expect(row.userId).toBe(ctx.user.id);
      expect(row.currencyUnit).toBe('USD');
    }
  });

  test('a money scale read of an account with no settings row writes nothing', async () => {
    expect(await rowCount('user_preferences')).toBe(0);
    expect(await repos().preferences.moneyScale(ctx.user.id)).toBe(100);
    expect(await rowCount('user_preferences')).toBe(0);
  });

  test('a money write in an account with no settings row commits the default row before the transaction that holds it', async () => {
    expect(await rowCount('user_preferences')).toBe(0);
    let heldRow: string | undefined;
    const { result, live } = await traceStatements(() =>
      repos().preferences.writeAtScale(ctx.user.id, 100, async () => {
        heldRow = (await repos().preferences.getByUserId(ctx.user.id))?.currencyUnit;
        return 'written';
      })
    );
    expect(result).toBe('written');
    expect(heldRow).toBe('USD');
    const created = live.sent.findIndex((text) => /^insert into "user_preferences"/.test(text));
    expect(created).toBeGreaterThan(-1);
    expect(lastBegin(live.sent)).toBeGreaterThan(created);
    expect(live.sent[lastBegin(live.sent) + 1]).toMatch(
      /^select "user_preferences"\."currency_unit" as currency from "user_preferences"/
    );
  });

  test('a money write at another scale in an account with no settings row is refused after the default row exists', async () => {
    await expect(
      repos().preferences.writeAtScale(ctx.user.id, 1, async () => 'written')
    ).rejects.toThrow('The currency changed while this was being saved. Reload and try again');
    expect(await rowCount('user_preferences')).toBe(1);
  });

  test('a money write whose ensured settings row is gone before the lock writes nothing and is refused', async () => {
    const ensure = spyOn(repos().preferences, 'getOrCreate').mockImplementation(
      async () => ({}) as never
    );
    let wrote = false;
    try {
      await expect(
        repos().preferences.writeAtScale(ctx.user.id, 100, async () => {
          wrote = true;
          return 'written';
        })
      ).rejects.toThrow('The currency changed while this was being saved. Reload and try again');
      expect(ensure).toHaveBeenCalledTimes(1);
    } finally {
      ensure.mockRestore();
    }
    expect(wrote).toBe(false);
    expect(await rowCount('user_preferences')).toBe(0);
  });

  test('a money write runs only after its transaction has locked a committed settings row', async () => {
    await repos().preferences.getOrCreate(ctx.user.id);
    const { live } = await traceStatements(() =>
      repos().preferences.writeAtScale(ctx.user.id, 100, () =>
        repos().preferences.language(ctx.user.id)
      )
    );
    const write = live.sent.findIndex((text) =>
      /^select "language" from "user_preferences"/.test(text)
    );
    expect(write).toBeGreaterThan(-1);
    const statementsBeforeWrite = live.sent.slice(0, write);
    const begin = lastBegin(statementsBeforeWrite);
    expect(begin).toBeGreaterThan(-1);
    expect(statementsBeforeWrite.slice(begin + 1)).toEqual([
      expect.stringMatching(
        /^select "user_preferences"\."currency_unit" as currency from "user_preferences" where/
      ),
    ]);
  });

  test('a money write in an account with a settings row reads it in one locked statement and creates nothing', async () => {
    await repos().preferences.getOrCreate(ctx.user.id);
    await ctx.sql.run("UPDATE user_preferences SET currency_unit = 'JPY' WHERE user_id = ?", [
      ctx.user.id,
    ]);
    const { result, live } = await traceStatements(() =>
      repos().preferences.writeAtScale(ctx.user.id, 1, async () => 'written')
    );
    expect(result).toBe('written');
    expect(live.sent.filter((text) => text.includes('"user_preferences"'))).toEqual([
      expect.stringMatching(/^select .* from "user_preferences"/),
    ]);
    expect(live.sent.filter((text) => /^begin\b/i.test(text))).toHaveLength(1);
  });

  test('concurrent repos().syncState.getOrCreate returns one shared row', async () => {
    const rows = await Promise.all([
      repos().syncState.getOrCreate(ctx.user.id),
      repos().syncState.getOrCreate(ctx.user.id),
      repos().syncState.getOrCreate(ctx.user.id),
    ]);

    expect(await rowCount('sync_state')).toBe(1);
    for (const row of rows) {
      expect(row.userId).toBe(ctx.user.id);
    }
  });

  test('concurrent first-time markDataChanged stamps the sync-state row without erroring', async () => {
    await Promise.all([
      repos().syncState.markDataChanged(ctx.user.id),
      repos().syncState.markDataChanged(ctx.user.id),
    ]);

    expect(await rowCount('sync_state')).toBe(1);
    const state = await repos().syncState.getOrCreate(ctx.user.id);
    expect(state.lastDataChangeDate).not.toBeNull();
  });
});
