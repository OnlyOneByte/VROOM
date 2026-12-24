import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type TestApp,
} from '../../../test-helpers/http-client';
import {
  type Members,
  memberDriverId,
  overrideOn,
  seedCar,
  seedMembers,
} from '../../../test-helpers/members';
import type { SettlementEntry } from '../ledger';
import { computeBalances, parseRules } from '../split';
import { type CarShareData, loadCarShareData } from '../stats';
import { computeBalances as devComputeBalances } from './reference/dev-split';

let ctx: TestApp;
let m: Members;
const CAR = 'sp-car';
const base = `/api/v1/vehicles/${CAR}/drivers`;
const PERIOD = '?from=2024-03-01T00:00:00.000Z&to=2024-03-31T23:59:59.000Z';
const at = (day: string) => Math.floor(Date.parse(day) / 1000);

interface Balances {
  scope: 'everyone' | 'own';
  rules: unknown;
  drivers: { driverId: string; owed: number; paid: number; balance: number; you: boolean }[];
  transfers: { fromDriverId: string; toDriverId: string; amount: number }[];
  total: number | null;
  unassigned: number | null;
  unpaid: number | null;
}

async function balancesWith(period: { from: number; to: number }, settlements: SettlementEntry[]) {
  const data = await loadCarShareData(appContext().asyncDb, CAR, period, { hideFinancials: false });
  return computeBalances(data, parseRules(data.car?.carShareRules), { settlements });
}

let owner = '';
let editor = '';

async function trip(id: string, start: number, end: number, driverId: string) {
  await ctx.sql.run(
    "INSERT INTO trips (id, vehicle_id, user_id, start_odometer, end_odometer, purpose, trip_date, driver_id) VALUES (?, ?, ?, ?, ?, 'personal', ?, ?)",
    [id, CAR, ctx.user.id, start, end, at('2024-03-05'), driverId]
  );
}

async function expense(
  id: string,
  category: string,
  cents: number,
  payer: string | null,
  source?: string,
  day = '2024-03-10'
) {
  await ctx.sql.run(
    'INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, paid_by_driver_id, source_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [id, CAR, ctx.user.id, category, at(day), cents, payer, source ?? null]
  );
}

const paidOn = (day: string, id: string, category: string, cents: number, payer: string) =>
  expense(id, category, cents, payer, undefined, day);

const PAYER_RULES = { running: { kind: 'payer' }, ownership: { kind: 'payer' } };

async function balances(as: { request: TestApp['authed'] } | null = null): Promise<Balances> {
  const res = as
    ? await as.request('GET', `${base}/balances${PERIOD}`)
    : await ctx.authed('GET', `${base}/balances${PERIOD}`);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Balances>>(res)).data;
}

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'sp');
  await ctx.authed('PUT', `/api/v1/vehicles/${CAR}/car-share`, { enabled: true });
  owner = (await memberDriverId(ctx, CAR, ctx.user.id)) ?? '';
  editor = (await memberDriverId(ctx, CAR, m.editor.id)) ?? '';
  await trip('sp-t1', 1000, 1300, owner);
  await trip('sp-t2', 1300, 1400, editor);
  await expense('sp-fuel', 'fuel', 8000, owner);
  await expense('sp-ins', 'financial', 12000, owner, 'insurance_term');
}, 20_000);
afterEach(() => ctx.close());

describe('split rules and balances', () => {
  test('by default running costs follow distance and ownership costs stay with the payer', async () => {
    const rules = await json<DataEnvelope<unknown>>(await ctx.authed('GET', `${base}/rules`));
    expect(rules.data).toEqual({ running: { kind: 'distance' }, ownership: { kind: 'payer' } });
    const data = await balances();
    expect(data.scope).toBe('everyone');
    expect(data.transfers).toEqual([
      expect.objectContaining({ fromDriverId: editor, toDriverId: owner, amount: 20 }),
    ]);
    expect(data.total).toBe(200);
  });

  test('a cost with no payer is left out of the shares, so what each driver owes is what the settle-up moves', async () => {
    await expense('sp-wash', 'misc', 4000, null);
    const data = await balances();
    const of = (id: string) => data.drivers.find((d) => d.driverId === id);

    expect(data.unpaid).toBe(40);
    expect(of(owner)).toMatchObject({ owed: 180, paid: 200, balance: -20 });
    expect(of(editor)).toMatchObject({ owed: 20, paid: 0, balance: 20 });
    expect(data.drivers.reduce((sum, d) => sum + d.balance, 0)).toBe(0);
    expect(data.transfers).toEqual([
      expect.objectContaining({ fromDriverId: editor, toDriverId: owner, amount: 20 }),
    ]);
    expect(data.total).toBe(240);
  });

  test('when no cost has a payer yet, nobody owes anything and the whole amount is reported as unpaid', async () => {
    await ctx.sql.run('DELETE FROM expenses WHERE vehicle_id = ?', [CAR]);
    await expense('sp-old-fuel', 'fuel', 5000, null);
    const data = await balances();

    expect(data.unpaid).toBe(50);
    expect(data.drivers.every((d) => d.balance === 0)).toBe(true);
    expect(data.transfers).toEqual([]);
  });

  test('fixed ownership shares move the premium, and someone who cannot see it does not', async () => {
    const rules = {
      running: { kind: 'distance' },
      ownership: { kind: 'fixed', shares: { [owner]: 50, [editor]: 50 } },
    };
    expect((await ctx.authed('PUT', `${base}/rules`, rules)).status).toBe(200);
    expect((await balances()).transfers).toEqual([
      expect.objectContaining({ fromDriverId: editor, toDriverId: owner, amount: 80 }),
    ]);
    await overrideOn(ctx, CAR, m.coOwner, 'vehicle.insurance.read', 'deny');
    expect((await balances(m.coOwner)).transfers).toEqual([
      expect.objectContaining({ fromDriverId: editor, toDriverId: owner, amount: 20 }),
    ]);
  });

  test('a driver without the full view sees only their own balance and transfers', async () => {
    const data = await balances(m.editor);
    expect(data.scope).toBe('own');
    expect(data.drivers.map((d) => d.driverId)).toEqual([editor]);
    expect(data.drivers[0]).toMatchObject({ owed: 20, paid: 0, balance: 20, you: true });
    expect(data.total).toBeNull();
  });

  test("a driver without the full view sees only their own fixed share, not anyone else's", async () => {
    const rules = {
      running: { kind: 'distance' },
      ownership: { kind: 'fixed', shares: { [owner]: 70, [editor]: 30 } },
    };
    await ctx.authed('PUT', `${base}/rules`, rules);
    const own = {
      running: { kind: 'distance' },
      ownership: { kind: 'fixed', shares: { [editor]: 30 } },
    };
    const read = await json<DataEnvelope<unknown>>(await m.editor.request('GET', `${base}/rules`));
    expect(read.data).toEqual(own);
    expect((await balances(m.editor)).rules).toEqual(own);
    const full = await json<DataEnvelope<unknown>>(await ctx.authed('GET', `${base}/rules`));
    expect(full.data).toEqual(rules);
  });

  test('rules are checked: shares add up to 100 and name active drivers of this car', async () => {
    const bad = (shares: Record<string, number>) =>
      ctx.authed('PUT', `${base}/rules`, {
        running: { kind: 'fixed', shares },
        ownership: { kind: 'payer' },
      });
    expect((await bad({ [owner]: 60, [editor]: 30 })).status).toBe(400);
    expect((await bad({ [owner]: 50, 'someone-else': 50 })).status).toBe(400);
    const equalOwnership = { running: { kind: 'distance' }, ownership: { kind: 'equal' } };
    expect((await ctx.authed('PUT', `${base}/rules`, equalOwnership)).status).toBe(400);
    const asEditor = await m.editor.request('PUT', `${base}/rules`, {
      running: { kind: 'equal' },
      ownership: { kind: 'payer' },
    });
    expect(asEditor.status).toBe(403);
  });

  test('rules are not on the vehicle any more, and nothing is there while sharing is off', async () => {
    const vehicle = await json<DataEnvelope<Record<string, unknown>>>(
      await m.viewer.request('GET', `/api/v1/vehicles/${CAR}`)
    );
    expect(vehicle.data).not.toHaveProperty('carShareRules');
    await ctx.authed('PUT', `/api/v1/vehicles/${CAR}/car-share`, { enabled: false });
    expect((await ctx.authed('GET', `${base}/rules`)).status).toBe(404);
    expect((await ctx.authed('GET', `${base}/balances${PERIOD}`)).status).toBe(404);
  });

  test('with a guest and five members the whole response is exactly the balances, in driver order', async () => {
    const added = await ctx.authed('POST', base, { name: 'Guest' });
    const guest = (await json<DataEnvelope<{ id: string }>>(added)).data.id;
    await expense('sp-wash', 'misc', 3000, guest);
    const listed = await json<DataEnvelope<{ id: string; name: string; color: string }[]>>(
      await ctx.authed('GET', base)
    );
    expect(listed.data.length).toBeGreaterThanOrEqual(6);
    const nameOf = (id: string) => listed.data.find((d) => d.id === id)?.name;
    const figures: Record<string, { owed: number; paid: number; balance: number }> = {
      [owner]: { owed: 202.5, paid: 200, balance: 2.5 },
      [editor]: { owed: 27.5, paid: 0, balance: 27.5 },
      [guest]: { owed: 0, paid: 30, balance: -30 },
    };
    const expected = {
      success: true,
      data: {
        scope: 'everyone',
        rules: { running: { kind: 'distance' }, ownership: { kind: 'payer' } },
        drivers: listed.data.map((d) => ({
          driverId: d.id,
          name: d.name,
          color: d.color,
          guest: d.id === guest,
          you: d.id === owner,
          ...(figures[d.id] ?? { owed: 0, paid: 0, balance: 0 }),
        })),
        transfers: [
          {
            fromDriverId: editor,
            fromName: nameOf(editor),
            toDriverId: guest,
            toName: 'Guest',
            amount: 27.5,
          },
          {
            fromDriverId: owner,
            fromName: nameOf(owner),
            toDriverId: guest,
            toName: 'Guest',
            amount: 2.5,
          },
        ],
        total: 230,
        unassigned: 0,
        unpaid: 0,
      },
    };
    expect(await (await ctx.authed('GET', `${base}/balances${PERIOD}`)).text()).toBe(
      JSON.stringify(expected)
    );
  });

  test('a shared car with no drivers has no balances, and its costs are all unpaid', async () => {
    await seedCar(ctx, 'sp-empty');
    await ctx.sql.run('UPDATE vehicles SET car_share_enabled = TRUE WHERE id = ?', ['sp-empty']);
    await ctx.sql.run(
      "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES ('sp-empty-fuel', 'sp-empty', ?, 'fuel', ?, 4000)",
      [ctx.user.id, at('2024-03-10')]
    );
    const empty = '/api/v1/vehicles/sp-empty/drivers';
    const rules = { running: { kind: 'distance' }, ownership: { kind: 'payer' } };
    expect(await (await ctx.authed('GET', `${empty}/rules`)).text()).toBe(
      JSON.stringify({ success: true, data: rules })
    );
    const expected = {
      success: true,
      data: {
        scope: 'everyone',
        rules,
        drivers: [],
        transfers: [],
        total: 40,
        unassigned: 0,
        unpaid: 40,
      },
    };
    expect(await (await ctx.authed('GET', `${empty}/balances${PERIOD}`)).text()).toBe(
      JSON.stringify(expected)
    );
  });

  async function payerOrder(hideFinancials: boolean) {
    const period = {
      from: Date.parse('2024-03-01T00:00:00.000Z'),
      to: Date.parse('2024-03-31T23:59:59.000Z'),
    };
    await ctx.sql.run('ANALYZE');
    const data = await loadCarShareData(appContext().asyncDb, CAR, period, { hideFinancials });
    const mine = computeBalances(data, parseRules(data.car?.carShareRules));
    const dev = await devComputeBalances(appContext().asyncDb, CAR, { period, hideFinancials });
    return { mine: [...mine.balances], dev: [...dev.balances] };
  }

  test('under the payer rule, drivers whose costs fall on distinct dates come in the order dev read them', async () => {
    const added = await ctx.authed('POST', base, { name: 'Guest' });
    const guest = (await json<DataEnvelope<{ id: string }>>(added)).data.id;
    expect((await ctx.authed('PUT', `${base}/rules`, PAYER_RULES)).status).toBe(200);
    await ctx.sql.run('DELETE FROM expenses WHERE vehicle_id = ?', [CAR]);
    await paidOn('2024-03-25', 'sp-a', 'fuel', 500, owner);
    await paidOn('2024-03-11', 'sp-b', 'fuel', 500, guest);
    await paidOn('2024-03-15', 'sp-c', 'misc', 400, editor);
    await paidOn('2024-03-01', 'sp-d', 'fuel', 300, editor);
    await expense('sp-e', 'financial', 900, guest, 'insurance_term', '2024-03-20');
    await expense('sp-f', 'regulatory', 200, owner, undefined, '2024-03-02');
    for (const hideFinancials of [false, true]) {
      const { mine, dev } = await payerOrder(hideFinancials);
      expect(new Set(mine.map(([id]) => id))).toEqual(new Set([owner, guest, editor]));
      expect(mine).toEqual(dev);
    }
  });

  test('under the payer rule, same-day costs come in (created_at, id) order, the only change from dev', async () => {
    const added = await ctx.authed('POST', base, { name: 'Guest' });
    const guest = (await json<DataEnvelope<{ id: string }>>(added)).data.id;
    expect((await ctx.authed('PUT', `${base}/rules`, PAYER_RULES)).status).toBe(200);
    await ctx.sql.run('DELETE FROM expenses WHERE vehicle_id = ?', [CAR]);
    for (const [id, cents, payer, createdAt] of [
      ['sp-tie-m', 700, owner, 500],
      ['sp-tie-a', 500, editor, 500],
      ['sp-tie-z', 300, guest, null],
    ] as const) {
      await ctx.sql.run(
        "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, paid_by_driver_id, created_at) VALUES (?, ?, ?, 'fuel', ?, ?, ?, ?)",
        [id, CAR, ctx.user.id, at('2024-03-10'), cents, payer, createdAt]
      );
    }
    const { mine, dev } = await payerOrder(false);
    expect(mine.map(([id]) => id)).toEqual([guest, editor, owner]);
    expect(new Map(mine)).toEqual(new Map(dev));
  });

  test('under the payer rule, only costs next to each other on one date swap, so no payer moves across another date', () => {
    const cost = (id: string, day: string, payer: string, createdAt: number) => ({
      category: 'maintenance',
      cents: 100,
      payer,
      date: Date.parse(day),
      createdAt,
      id,
    });
    const payersFor = (costs: ReturnType<typeof cost>[]) => {
      const data: CarShareData = {
        car: null,
        period: { from: Date.parse('2024-03-01'), to: Date.parse('2024-03-31') },
        points: [],
        spans: [],
        spending: [],
        costs,
        drivers: [],
        scale: 1,
      };
      return [...computeBalances(data, parseRules(PAYER_RULES)).balances.keys()];
    };
    expect(
      payersFor([
        cost('a', '2024-03-04', 'owner', 2),
        cost('b', '2024-03-05', 'editor', 9),
        cost('c', '2024-03-06', 'guest', 4),
        cost('d', '2024-03-05', 'owner', 1),
      ])
    ).toEqual(['owner', 'editor', 'guest']);
    expect(
      payersFor([
        cost('a', '2024-03-05', 'editor', 5),
        cost('b', '2024-03-06', 'guest', 3),
        cost('c', '2024-03-05', 'co-owner', 1),
      ])
    ).toEqual(['editor', 'guest', 'co-owner']);
    expect(
      payersFor([
        cost('a', '2024-03-04', 'guest', 0),
        cost('z', '2024-03-05', 'editor', 5),
        cost('y', '2024-03-05', 'owner', 1),
        cost('x', '2024-03-05', 'co-owner', 1),
      ])
    ).toEqual(['guest', 'co-owner', 'owner', 'editor']);
  });

  test('balances need permission to see costs', async () => {
    await overrideOn(ctx, CAR, m.editor, 'vehicle.expense.read', 'deny');
    expect((await m.editor.request('GET', `${base}/balances${PERIOD}`)).status).toBe(403);
  });

  test('recorded payments between drivers count against their balances', async () => {
    const period = { from: Date.parse('2024-03-01'), to: Date.parse('2024-03-31T23:59:59Z') };
    const paid = (amount: number): SettlementEntry => ({
      id: `sp-pay-${amount}`,
      fromDriverId: editor,
      toDriverId: owner,
      amount,
      date: new Date('2024-03-20'),
      note: null,
      createdAt: new Date('2024-03-20'),
    });
    const run = (settlements: SettlementEntry[]) => balancesWith(period, settlements);

    const part = await run([paid(500)]);
    expect([part.balances.get(owner), part.balances.get(editor)]).toEqual([-1500, 1500]);
    expect(part.transfers).toEqual([{ from: editor, to: owner, amount: 1500 }]);

    const full = await run([paid(2000)]);
    expect(Object.fromEntries(full.settled)).toEqual({ [editor]: 2000, [owner]: -2000 });
    expect([full.balances.get(owner), full.balances.get(editor)]).toEqual([0, 0]);
    expect([...full.balances.values()].filter((b) => b !== 0)).toEqual([]);
    expect(full.transfers).toEqual([]);
    expect(full.paid).toEqual((await run([])).paid);
  });

  test('a payment in a period with no costs gives both drivers a balance', async () => {
    const period = { from: Date.parse('2024-05-01'), to: Date.parse('2024-05-31T23:59:59Z') };
    const payment: SettlementEntry = {
      id: 'sp-pay-may',
      fromDriverId: editor,
      toDriverId: owner,
      amount: 900,
      date: new Date('2024-05-10'),
      note: null,
      createdAt: new Date('2024-05-10'),
    };
    const result = await balancesWith(period, [payment]);
    expect(result.total).toBe(0);
    expect(result.balances.get(editor)).toBe(-900);
    expect(result.balances.get(owner)).toBe(900);
    expect(result.transfers).toEqual([{ from: owner, to: editor, amount: 900 }]);
  });
});
