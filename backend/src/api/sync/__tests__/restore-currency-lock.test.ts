import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appContext } from '../../../app-context';
import * as dialect from '../../../db/dialect';
import * as rowLocks from '../../../db/row-locks';
import { lockAccountMoney } from '../../../db/row-locks';
import { traceStatements } from '../../../db/statement-count';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { ZipArchive } from '../../../test-helpers/zip-archive';
import * as currencyRescale from '../../settings/currency-rescale';
import * as settingsRepository from '../../settings/repository';
import { restoreService } from '../restore';
import {
  BACKUP_CAR,
  BACKUP_EXPENSE,
  backupOf,
  CURRENCY_CHANGED,
  expectConflict,
  gateNextTransaction,
  moneyState,
  pauseFirstCallAfter,
  pauseFirstCallBefore,
  reachedWithin,
  rejectionOf,
  SEED_CAR,
  SEED_EXPENSE,
  seedMoney,
  setCurrency,
  settledTurns,
  tracked,
} from './money-lock-fixtures';

const LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended($1, 0))';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const changeToYen = () => ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' });

async function usdAccountWithBackup(): Promise<Buffer> {
  await setCurrency(ctx.user.id, 'USD');
  const zip = await backupOf(ctx.user.id, 'USD', 1234);
  await seedMoney(ctx.user.id);
  return zip;
}

function lockPositions(sent: string[]): { locks: number; afterBegin: boolean[] } {
  const positions = sent.flatMap((text, index) => (text === LOCK_SQL ? [index] : []));
  return {
    locks: positions.length,
    afterBegin: positions.map((index) => sent[index - 1] === 'BEGIN'),
  };
}

describe('the account money lock', () => {
  test('is the first statement of merge, replace, a replace without settings and the currency change on Postgres only, and preview never takes it', async () => {
    const bareZip = await backupOf(ctx.user.id, null, 4321);
    const zip = await usdAccountWithBackup();
    const traced = async (run: () => Promise<unknown>) =>
      lockPositions((await traceStatements(run)).live.sent);

    const preview = await traced(() =>
      restoreService.restoreFromBackup(ctx.user.id, zip, 'preview')
    );
    const merge = await traced(() => restoreService.restoreFromBackup(ctx.user.id, zip, 'merge'));
    const replace = await traced(() =>
      restoreService.restoreFromBackup(ctx.user.id, zip, 'replace')
    );
    const bareReplace = await traced(() =>
      restoreService.restoreFromBackup(ctx.user.id, bareZip, 'replace')
    );
    const change = await traced(async () => {
      const res = await changeToYen();
      expect(res.status, await res.text()).toBe(200);
    });

    const once = ON_POSTGRES ? { locks: 1, afterBegin: [true] } : { locks: 0, afterBegin: [] };
    expect({ preview, merge, replace, bareReplace, change }).toEqual({
      preview: { locks: 0, afterBegin: [] },
      merge: once,
      replace: once,
      bareReplace: once,
      change: once,
    });
  });

  test('restore and the currency change share one account-currency key', async () => {
    const zip = await usdAccountWithBackup();
    const keys = spyOn(dialect, 'writerLock');
    try {
      await restoreService.restoreFromBackup(ctx.user.id, zip, 'merge');
      await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
      const res = await changeToYen();
      expect(res.status, await res.text()).toBe(200);
      expect(keys.mock.calls).toEqual([
        [`account-currency:${ctx.user.id}`],
        [`account-currency:${ctx.user.id}`],
        [`account-currency:${ctx.user.id}`],
      ]);
    } finally {
      keys.mockRestore();
    }
  });

  test('after the lock, a restore locks the settings row and then the cars in statements of their own', async () => {
    const zip = await usdAccountWithBackup();
    const rowLocksOf = async (mode: 'preview' | 'merge' | 'replace') => {
      const { sent } = (
        await traceStatements(() => restoreService.restoreFromBackup(ctx.user.id, zip, mode))
      ).live;
      const begin = sent.indexOf('BEGIN');
      return sent.slice(begin + 1, begin + (mode === 'preview' ? 3 : 4));
    };
    const settingsRow = /^select 1 as found from "user_preferences" where .* for update$/;
    const cars =
      /^with "locked_0" as \(select 1 from "vehicles" where .* order by "vehicles"."id" for update\) select/;
    const expected = ON_POSTGRES
      ? {
          preview: [settingsRow, cars],
          merge: [LOCK_SQL, settingsRow, cars],
          replace: [LOCK_SQL, settingsRow, cars],
        }
      : null;
    const sent = {
      preview: await rowLocksOf('preview'),
      merge: await rowLocksOf('merge'),
      replace: await rowLocksOf('replace'),
    };
    if (!expected) {
      expect(Object.values(sent).flat()).not.toContain(LOCK_SQL);
      expect(
        Object.values(sent)
          .flat()
          .some((text) => / for update/.test(text))
      ).toBe(false);
      return;
    }
    for (const [mode, statements] of Object.entries(expected)) {
      const texts = sent[mode as keyof typeof sent];
      expect(texts, mode).toHaveLength(statements.length);
      statements.forEach((statement, i) => {
        if (typeof statement === 'string') expect(texts[i], mode).toBe(statement);
        else expect(texts[i], mode).toMatch(statement);
      });
    }
  });

  test('sends its key only inside a transaction on Postgres and nothing on SQLite', async () => {
    const db = appContext().asyncDb;
    const outside = lockAccountMoney(db, ctx.user.id);
    if (ON_POSTGRES) {
      await expect(outside).rejects.toThrow(
        'The account money lock lasts only inside a transaction'
      );
    } else {
      await expect(outside).resolves.toBeUndefined();
    }
    const { live } = await traceStatements(() =>
      db.transaction((tx) => lockAccountMoney(tx, ctx.user.id))
    );
    expect(live.sent.includes(LOCK_SQL)).toBe(ON_POSTGRES);
  });
});

describe('a restore and a currency change in one account run one after the other', () => {
  test('a currency change staged before a held merge waits for it, then rescales the merged rows too', async () => {
    const zip = await usdAccountWithBackup();
    const rescales = spyOn(currencyRescale, 'rescaleOwnedMoney');
    const staged = pauseFirstCallBefore(settingsRepository, 'updatePreferencesWithCurrency');
    const held = pauseFirstCallAfter(restoreService, 'insertBackupData');
    let entering: ReturnType<typeof gateNextTransaction> | undefined;
    try {
      const change = tracked(changeToYen());
      expect(await reachedWithin(staged.reached), 'the change parked before its transaction').toBe(
        true
      );
      const merge = tracked(restoreService.restoreFromBackup(ctx.user.id, zip, 'merge'));
      expect(await reachedWithin(held.reached), 'the merge parked inside its transaction').toBe(
        true
      );
      entering = gateNextTransaction();
      staged.resume();
      expect(await reachedWithin(entering.called), 'the change asked for its transaction').toBe(
        true
      );
      await settledTurns();
      expect(rescales).not.toHaveBeenCalled();
      expect(change.isSettled()).toBe(false);

      held.resume();
      const [merged, changed] = await Promise.all([merge.done, change.done]);
      expect(merged.success).toBe(true);
      expect(changed.status, await changed.text()).toBe(200);
    } finally {
      entering?.restore();
      staged.restore();
      held.restore();
      rescales.mockRestore();
    }

    expect(await moneyState(ctx.user.id)).toEqual({
      currency: ['JPY'],
      carPrice: { [SEED_CAR]: 50, [BACKUP_CAR]: null },
      expenses: { [SEED_EXPENSE]: 30, [BACKUP_EXPENSE]: 12 },
      loan: { originalAmount: 4000, paymentAmount: 20 },
    });
  });

  test('a merge staged before a held currency change waits for it, then refuses with the existing currency message', async () => {
    const zip = await usdAccountWithBackup();
    const staged = pauseFirstCallBefore(restoreService, 'applyRestore');
    const held = pauseFirstCallAfter(currencyRescale, 'rescaleOwnedMoney');
    let entering: ReturnType<typeof gateNextTransaction> | undefined;
    try {
      const merge = tracked(restoreService.restoreFromBackup(ctx.user.id, zip, 'merge'));
      expect(await reachedWithin(staged.reached), 'the merge parked before its transaction').toBe(
        true
      );
      const change = tracked(changeToYen());
      expect(await reachedWithin(held.reached), 'the change parked inside its transaction').toBe(
        true
      );
      entering = gateNextTransaction();
      staged.resume();
      expect(await reachedWithin(entering.called), 'the merge asked for its transaction').toBe(
        true
      );
      await settledTurns();
      expect(merge.isSettled()).toBe(false);

      held.resume();
      const changed = await change.done;
      expect(changed.status, await changed.text()).toBe(200);
      const [refused] = await Promise.allSettled([merge.done]);
      expectConflict(rejectionOf(refused), CURRENCY_CHANGED);
    } finally {
      entering?.restore();
      staged.restore();
      held.restore();
    }

    expect(await moneyState(ctx.user.id)).toEqual({
      currency: ['JPY'],
      carPrice: { [SEED_CAR]: 50 },
      expenses: { [SEED_EXPENSE]: 30 },
      loan: { originalAmount: 4000, paymentAmount: 20 },
    });
  });
});

describe('the settings row of a replace restore', () => {
  const settingsWrites = (sent: string[]) =>
    sent.filter((text) => /^(insert into|update|delete from) "user_preferences"/.test(text));
  const currencies = async () =>
    (
      await ctx.sql.all<{ currency: string }>(
        'SELECT currency_unit AS currency FROM user_preferences WHERE user_id = ?',
        [ctx.user.id]
      )
    ).map((row) => row.currency);
  const BACKUP_SETTINGS = ['fr', 'ocean', 0.5, 'monthly', 15] as const;
  const LIVE_SETTINGS = ['es', 'dark', 0.25, 'daily', 30] as const;
  const setSettings = (values: readonly (string | number)[]) =>
    ctx.sql.run(
      'UPDATE user_preferences SET language = ?, theme_preference = ?, business_mileage_rate = ?, backup_frequency = ?, sync_inactivity_minutes = ? WHERE user_id = ?',
      [...values, ctx.user.id]
    );
  const storedSettings = () =>
    ctx.sql.all(
      'SELECT currency_unit, language, theme_preference, business_mileage_rate, backup_frequency, sync_inactivity_minutes FROM user_preferences WHERE user_id = ?',
      [ctx.user.id]
    );
  const storedRow = async () => {
    const [row] = await ctx.sql.all<Record<string, unknown>>(
      'SELECT * FROM user_preferences WHERE user_id = ?',
      [ctx.user.id]
    );
    const { created_at: _created, updated_at: _updated, ...settings } = row ?? {};
    return settings;
  };
  const keptRow = () =>
    ON_POSTGRES
      ? spyOn(rowLocks, 'lockAccountRowsForRestore')
      : spyOn(rowLocks, 'lockAccountRowsForRestore').mockResolvedValue(true);

  function frozenYenBackup(): Buffer {
    const dir = join(import.meta.dir, 'fixtures', 'backup-3.1.0-jpy');
    const zip = new ZipArchive();
    for (const name of readdirSync(dir).sort()) zip.addFile(name, readFileSync(join(dir, name)));
    return zip.toBuffer();
  }

  test("a replace that locked the settings row updates it with the backup's settings and never deletes it", async () => {
    await setCurrency(ctx.user.id, 'USD');
    await setSettings(BACKUP_SETTINGS);
    const zip = await backupOf(ctx.user.id, 'KWD', 12000);
    await setSettings(LIVE_SETTINGS);
    const locked = keptRow();
    try {
      const { result, live } = await traceStatements(() =>
        restoreService.restoreFromBackup(ctx.user.id, zip, 'replace')
      );
      expect(await locked.mock.results[0]?.value).toBe(true);
      expect(result.imported?.userPreferences).toBe(1);
      const writes = settingsWrites(live.sent);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatch(
        /^update "user_preferences" set .*"currency_unit" = .* where "user_preferences"\."user_id" = (\?|\$\d+) returning/
      );
    } finally {
      locked.mockRestore();
    }
    expect(await storedSettings()).toEqual([
      {
        currency_unit: 'KWD',
        language: 'fr',
        theme_preference: 'ocean',
        business_mileage_rate: 0.5,
        backup_frequency: 'monthly',
        sync_inactivity_minutes: 15,
      },
    ]);
  });

  test('a kept settings row restored from a backup without a language column clears the language, as an inserted row does', async () => {
    await setCurrency(ctx.user.id, 'JPY');
    await setSettings(LIVE_SETTINGS);
    const locked = keptRow();
    try {
      const result = await restoreService.restoreFromBackup(
        ctx.user.id,
        frozenYenBackup(),
        'replace'
      );
      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(await locked.mock.results[0]?.value).toBe(true);
    } finally {
      locked.mockRestore();
    }
    const settings = await ctx.authed('GET', '/api/v1/settings');
    expect(settings.status).toBe(200);
    const { data } = (await settings.json()) as { data: { language: string | null } };
    expect(data.language).toBeNull();
    expect(await storedSettings()).toEqual([
      {
        currency_unit: 'JPY',
        language: null,
        theme_preference: 'default',
        business_mileage_rate: 0,
        backup_frequency: 'weekly',
        sync_inactivity_minutes: 5,
      },
    ]);
  });

  test.skipIf(ON_POSTGRES)(
    'the kept-row update stores the same settings row as the delete and insert',
    async () => {
      await setCurrency(ctx.user.id, 'JPY');
      await setSettings(LIVE_SETTINGS);
      const locked = keptRow();
      try {
        await restoreService.restoreFromBackup(ctx.user.id, frozenYenBackup(), 'replace');
      } finally {
        locked.mockRestore();
      }
      const updated = await storedRow();
      await setSettings(LIVE_SETTINGS);
      const plain = spyOn(rowLocks, 'lockAccountRowsForRestore');
      try {
        await restoreService.restoreFromBackup(ctx.user.id, frozenYenBackup(), 'replace');
        expect(await plain.mock.results[0]?.value).toBe(false);
      } finally {
        plain.mockRestore();
      }
      expect(updated).toEqual(await storedRow());
    }
  );

  test("a replace into an account with no settings row inserts the backup's row, never an upsert", async () => {
    await setCurrency(ctx.user.id, 'USD');
    const zip = await backupOf(ctx.user.id, 'KWD', 12000);
    await ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [ctx.user.id]);
    const locked = spyOn(rowLocks, 'lockAccountRowsForRestore');
    try {
      const { result, live } = await traceStatements(() =>
        restoreService.restoreFromBackup(ctx.user.id, zip, 'replace')
      );
      expect(await locked.mock.results[0]?.value).toBe(false);
      expect(result.imported?.userPreferences).toBe(1);
      const writes = settingsWrites(live.sent).filter((text) => !text.startsWith('delete'));
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatch(/^insert into "user_preferences"/);
      expect(writes[0]).not.toMatch(/on conflict/i);
    } finally {
      locked.mockRestore();
    }
    expect(await currencies()).toEqual(['KWD']);
  });
});

describe('a split edit authorized before a same-currency replace', () => {
  const CAR_CHANGED = 'This car changed owners or was removed while saving. Reload and try again.';

  type Leg = { id: string; car: string; category: string; amount: number };

  async function car(model: string): Promise<string> {
    const res = await ctx.authed('POST', '/api/v1/vehicles', { make: 'Rest', model, year: 2020 });
    expect(res.status).toBe(201);
    return ((await res.json()) as { data: { id: string } }).data.id;
  }

  const legRows = (groupId: string) =>
    ctx.sql.all<Leg>(
      'SELECT id, vehicle_id AS car, category, expense_amount AS amount FROM expenses WHERE group_id = ? ORDER BY vehicle_id',
      [groupId]
    );

  async function editorSplit(level: 'editor' | 'co_owner' = 'editor') {
    await setCurrency(ctx.user.id, 'USD');
    const cars = [await car('Kept'), await car('Moved')];
    const otherCar = await car('Unshared');
    const editor = await createInvitee(ctx, 'split-editor');
    for (const shared of cars) await shareCar(ctx, shared, editor, level);
    const created = await ctx.authed('POST', '/api/v1/expenses/split', {
      splitConfig: { method: 'even', vehicleIds: cars },
      category: 'maintenance',
      date: '2024-02-01T00:00:00.000Z',
      totalAmount: 30,
    });
    expect(created.status).toBe(201);
    const { groupId } = ((await created.json()) as { data: { groupId: string } }).data;
    return { cars, otherCar, editor, groupId };
  }

  async function backupWhere(groupId: string, apply: string, undo: string, params = [groupId]) {
    await ctx.sql.run(apply, params);
    const zip = await backupOf(ctx.user.id, 'USD', 1234);
    const backupLegs = await legRows(groupId);
    await ctx.sql.run(undo, params);
    return { zip, backupLegs };
  }

  async function editRacingReplace(
    split: Awaited<ReturnType<typeof editorSplit>>,
    zip: Buffer,
    {
      pausedAt = [appContext().repos.preferences, 'writeAtScale'],
      vehicleIds = split.cars,
    }: { pausedAt?: [object, string]; vehicleIds?: string[] } = {}
  ) {
    const before = await legRows(split.groupId);
    const paused = pauseFirstCallBefore(...pausedAt);
    try {
      const edit = split.editor.request('PUT', `/api/v1/expenses/split/${split.groupId}`, {
        splitConfig: { method: 'even', vehicleIds },
        totalAmount: 12,
      });
      expect(await reachedWithin(paused.reached), 'the edit paused before its write').toBe(true);
      await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
      paused.resume();
      const response = await edit;
      const body = (await response.json()) as { error?: { message: string } };
      return { before, status: response.status, message: body.error?.message };
    } finally {
      paused.restore();
    }
  }

  const byCar = (a: { car: string }, b: { car: string }) => (a.car < b.car ? -1 : 1);

  const legMovedTo = (split: Awaited<ReturnType<typeof editorSplit>>) =>
    backupWhere(
      split.groupId,
      `UPDATE expenses SET vehicle_id = '${split.otherCar}' WHERE group_id = ? AND vehicle_id = '${split.cars[1]}'`,
      `UPDATE expenses SET vehicle_id = '${split.cars[1]}' WHERE group_id = ? AND vehicle_id = '${split.otherCar}'`
    );

  const editorShares = (split: Awaited<ReturnType<typeof editorSplit>>) =>
    ctx.sql.all<{ car: string }>(
      'SELECT vehicle_id AS car FROM vehicle_shares WHERE shared_with_id = ? ORDER BY vehicle_id',
      [split.editor.id]
    );

  test("is refused when the replace moved a leg to a car the editor can't write between the edit's read and its lock, and the backup's legs stay", async () => {
    const split = await editorSplit();
    const { zip, backupLegs } = await legMovedTo(split);
    expect(backupLegs.map((leg) => leg.car)).toEqual([split.cars[0], split.otherCar].sort());
    const outcome = await editRacingReplace(split, zip);
    expect(outcome.before.map((leg) => leg.car)).toEqual([...split.cars].sort());
    expect({ status: outcome.status, message: outcome.message }).toEqual({
      status: 409,
      message: CAR_CHANGED,
    });
    expect(await legRows(split.groupId)).toEqual(backupLegs);
  });

  test("checks the car it already loaded from the request again under the lock, so a replace that dropped the editor's share on it is refused and the backup's legs stay", async () => {
    const split = await editorSplit();
    const { zip, backupLegs } = await legMovedTo(split);
    await shareCar(ctx, split.otherCar, split.editor, 'editor');
    const outcome = await editRacingReplace(split, zip, {
      vehicleIds: [...split.cars, split.otherCar],
    });
    expect(outcome.before.map((leg) => leg.car)).toEqual([...split.cars].sort());
    expect({ status: outcome.status, message: outcome.message }).toEqual({
      status: 409,
      message: CAR_CHANGED,
    });
    expect(await legRows(split.groupId)).toEqual(backupLegs);
    expect(await editorShares(split)).toEqual(split.cars.map((car) => ({ car })).sort(byCar));
  });

  test("is refused when the replace restored one of the split's cars archived under the same id, and the backup's legs stay", async () => {
    const split = await editorSplit();
    const archived = split.cars[1] ?? '';
    const { zip, backupLegs } = await backupWhere(
      split.groupId,
      'UPDATE vehicles SET archived_at = created_at WHERE id = ?',
      'UPDATE vehicles SET archived_at = NULL WHERE id = ?',
      [archived]
    );
    const outcome = await editRacingReplace(split, zip);
    expect({ status: outcome.status, message: outcome.message }).toEqual({
      status: 409,
      message: CAR_CHANGED,
    });
    expect(await legRows(split.groupId)).toEqual(backupLegs);
    const [restored] = await ctx.sql.all<{ archived: unknown }>(
      'SELECT archived_at AS archived FROM vehicles WHERE id = ?',
      [archived]
    );
    expect(restored?.archived).not.toBeNull();
  });

  test("is refused when the replace left the legs alone but restored a requested car with no leg archived, and the split's legs stay", async () => {
    const split = await editorSplit();
    await shareCar(ctx, split.otherCar, split.editor, 'editor');
    const { zip, backupLegs } = await backupWhere(
      split.groupId,
      'UPDATE vehicles SET archived_at = created_at WHERE id = ?',
      'UPDATE vehicles SET archived_at = NULL WHERE id = ?',
      [split.otherCar]
    );
    expect(backupLegs).toEqual(await legRows(split.groupId));
    const outcome = await editRacingReplace(split, zip, {
      vehicleIds: [...split.cars, split.otherCar],
    });
    expect({ status: outcome.status, message: outcome.message }).toEqual({
      status: 409,
      message: CAR_CHANGED,
    });
    expect(await legRows(split.groupId)).toEqual(backupLegs);
    const [restored] = await ctx.sql.all<{ archived: unknown }>(
      'SELECT archived_at AS archived FROM vehicles WHERE id = ?',
      [split.otherCar]
    );
    expect(restored?.archived).not.toBeNull();
  });

  test('hides the coordinates in its response when the location grant was revoked before the lock, while the edit itself is still allowed', async () => {
    const split = await editorSplit();
    await ctx.sql.run(
      'UPDATE expenses SET lat_e6 = 52520000, lng_e6 = 13405000 WHERE group_id = ?',
      [split.groupId]
    );
    for (const shared of split.cars) {
      await ctx.sql.run(
        "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, ?, 'vehicle', ?, 'vehicle.location.read', 'allow')",
        [`po-location-${shared}`, split.editor.id, shared]
      );
    }
    type Siblings = { data: { siblings: { latE6: number | null; lngE6: number | null }[] } };
    const points = (body: Siblings) =>
      body.data.siblings.map(({ latE6, lngE6 }) => ({ latE6, lngE6 }));
    const shown = await split.editor.request('GET', `/api/v1/expenses/split/${split.groupId}`);
    expect(points((await shown.json()) as Siblings)).toEqual(
      split.cars.map(() => ({ latE6: 52520000, lngE6: 13405000 }))
    );
    const paused = pauseFirstCallBefore(appContext().repos.preferences, 'writeAtScale');
    try {
      const edit = split.editor.request('PUT', `/api/v1/expenses/split/${split.groupId}`, {
        splitConfig: { method: 'even', vehicleIds: split.cars },
        totalAmount: 12,
      });
      expect(await reachedWithin(paused.reached), 'the edit paused before its write').toBe(true);
      await ctx.sql.run(
        "DELETE FROM permission_overrides WHERE permission = 'vehicle.location.read' AND user_id = ?",
        [split.editor.id]
      );
      paused.resume();
      const response = await edit;
      expect(response.status).toBe(200);
      expect(points((await response.json()) as Siblings)).toEqual(
        split.cars.map(() => ({ latE6: null, lngE6: null }))
      );
    } finally {
      paused.restore();
    }
  });

  test('saves the requested allocations when the replace moved a leg to a car the co-owner may edit and delete from', async () => {
    const split = await editorSplit('co_owner');
    await shareCar(ctx, split.otherCar, split.editor, 'co_owner');
    const { zip, backupLegs } = await legMovedTo(split);
    expect(backupLegs.map((leg) => leg.car)).toEqual([split.cars[0], split.otherCar].sort());
    const outcome = await editRacingReplace(split, zip);
    expect(outcome.status).toBe(200);
    const saved = (await legRows(split.groupId)).map(({ car, amount }) => ({ car, amount }));
    expect(saved).toEqual(split.cars.map((car) => ({ car, amount: 600 })).sort(byCar));
  });

  test('is refused when the replace made the split financial for an editor without financial access, and the backup stays', async () => {
    const split = await editorSplit();
    const { zip, backupLegs } = await backupWhere(
      split.groupId,
      "UPDATE expenses SET category = 'financial' WHERE group_id = ?",
      "UPDATE expenses SET category = 'maintenance' WHERE group_id = ?"
    );
    const outcome = await editRacingReplace(split, zip);
    expect(outcome.before.map((leg) => leg.category)).toEqual(['maintenance', 'maintenance']);
    expect({ status: outcome.status, message: outcome.message }).toEqual({
      status: 409,
      message: CAR_CHANGED,
    });
    expect(await legRows(split.groupId)).toEqual(backupLegs);
  });

  test('authorizes the legs it read, so a split turned financial after the access lookup is refused before any lock', async () => {
    const split = await editorSplit();
    const { zip, backupLegs } = await backupWhere(
      split.groupId,
      "UPDATE expenses SET category = 'financial' WHERE group_id = ?",
      "UPDATE expenses SET category = 'maintenance' WHERE group_id = ?"
    );
    const locked = spyOn(appContext().repos.preferences, 'writeAtScale');
    try {
      const outcome = await editRacingReplace(split, zip, {
        pausedAt: [appContext().repos.expenses, 'getSplitExpense'],
      });
      expect({ status: outcome.status, writes: locked.mock.calls.length }).toEqual({
        status: 404,
        writes: 0,
      });
    } finally {
      locked.mockRestore();
    }
    expect(await legRows(split.groupId)).toEqual(backupLegs);
  });

  test('is refused when the replace dropped the split, while a split that never existed is still not found', async () => {
    const split = await editorSplit();
    const { zip, backupLegs } = await backupWhere(
      split.groupId,
      "UPDATE expenses SET group_id = 'kept-out' WHERE group_id = ?",
      "UPDATE expenses SET group_id = ? WHERE group_id = 'kept-out'"
    );
    expect(backupLegs).toEqual([]);
    const outcome = await editRacingReplace(split, zip);
    expect({ status: outcome.status, message: outcome.message }).toEqual({
      status: 409,
      message: CAR_CHANGED,
    });
    expect(await legRows(split.groupId)).toEqual([]);
    const missing = await split.editor.request('PUT', '/api/v1/expenses/split/never-a-split', {
      splitConfig: { method: 'even', vehicleIds: split.cars },
      totalAmount: 12,
    });
    expect(missing.status).toBe(404);
  });
});
