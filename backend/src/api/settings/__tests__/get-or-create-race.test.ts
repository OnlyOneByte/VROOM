import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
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

  test('the money scale of an account with no settings row commits a default row, and reads it in one statement once it exists', async () => {
    expect(await rowCount('user_preferences')).toBe(0);
    expect(await repos().preferences.moneyScale(ctx.user.id)).toBe(100);
    expect(await rowCount('user_preferences')).toBe(1);
    await ctx.sql.run("UPDATE user_preferences SET currency_unit = 'JPY' WHERE user_id = ?", [
      ctx.user.id,
    ]);
    const { result, live } = await traceStatements(() =>
      repos().preferences.moneyScale(ctx.user.id)
    );
    expect(result).toBe(1);
    expect(live.sent).toHaveLength(1);
    expect(live.sent[0]).toMatch(/^select .* from "user_preferences"/);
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
