import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { appContext } from '../../../app-context';
import * as rowLocks from '../../../db/row-locks';
import { traceStatements } from '../../../db/statement-count';
import { assignServerRole } from '../../../permissions/grants';
import {
  createTestApp,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { seedVehicle } from '../../../test-helpers/seed';
import { completeAcceptance, planAcceptance } from '../../transfers/accept';
import { scheduleDeletionByAdmin } from '../admin-deletion';
import { clearDeletion, scheduleDeletion } from '../deletion';
import { purgeAccount, purgeDueDeletions } from '../deletion-purge';

const HOUR_SECONDS = 60 * 60;
const WEEK_SECONDS = 7 * 24 * HOUR_SECONDS;

let ctx: TestApp;
let car: string;
let member: Invitee;

beforeEach(async () => {
  ctx = await createTestApp();
  car = await seedVehicle(ctx, { nickname: 'Leaving Fit' });
  member = await createInvitee(ctx, 'pending-deletion-member', 'Sam');
  await shareCar(ctx, car, member, 'editor');
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

async function offer(): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/transfers', {
    vehicleId: car,
    toUserId: member.id,
  });
  const body = await json<{ data: { id: string } }>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.id;
}

async function ownerOf(vehicleId: string): Promise<string | undefined> {
  const row = await ctx.sql.get<{ user_id: string }>('SELECT user_id FROM vehicles WHERE id = ?', [
    vehicleId,
  ]);
  return row?.user_id;
}

async function statusOf(transferId: string): Promise<string | undefined> {
  const row = await ctx.sql.get<{ status: string }>(
    'SELECT status FROM vehicle_transfers WHERE id = ?',
    [transferId]
  );
  return row?.status;
}

async function decidedSecondOf(transferId: string): Promise<number> {
  const row = await ctx.sql.get<{ at: number | string }>(
    'SELECT decided_at AS at FROM vehicle_transfers WHERE id = ?',
    [transferId]
  );
  return Number(row?.at);
}

async function sessionIdOf(userId: string): Promise<string> {
  const row = await ctx.sql.get<{ id: string }>('SELECT id FROM sessions WHERE user_id = ?', [
    userId,
  ]);
  return row?.id ?? '';
}

async function graceFrom(userId: string, requestedSecond: number): Promise<void> {
  await ctx.sql.run(
    'UPDATE users SET deletion_requested_at = ?, deletion_due_at = ? WHERE id = ?',
    [requestedSecond, requestedSecond + WEEK_SECONDS, userId]
  );
}

async function auditsAbout(userId: string): Promise<string[]> {
  const rows = await ctx.sql.all<{ action: string }>(
    'SELECT action FROM audit_events WHERE target_id = ? ORDER BY action',
    [userId]
  );
  return rows.map((row) => row.action);
}

function unmoved(transferId: string) {
  return Promise.all([ownerOf(car), statusOf(transferId)]);
}

describe('accepting a hand-over onto an account with a pending deletion', () => {
  test('is refused with 409 account_pending_deletion and moves nothing', async () => {
    const id = await offer();
    await graceFrom(member.id, Math.floor(Date.now() / 1000));

    const res = await member.request('POST', `/api/v1/transfers/${id}/accept`);
    const body = await json<{ error?: { code?: string } }>(res);

    expect(res.status).toBe(409);
    expect(body.error?.code).toBe('account_pending_deletion');
    expect(await unmoved(id)).toEqual([ctx.user.id, 'pending']);
  });

  test('a self-service schedule that lands after the acceptance was planned is refused under the acceptance lock', async () => {
    const id = await offer();
    const db = appContext().asyncDb;
    const plan = await planAcceptance(db, id, member.id);
    await scheduleDeletion({ id: member.id, sessionId: await sessionIdOf(member.id) });

    await expect(completeAcceptance(db, plan, 'Sam')).rejects.toMatchObject({
      statusCode: 409,
      code: 'account_pending_deletion',
    });
    expect(await unmoved(id)).toEqual([ctx.user.id, 'pending']);
  });

  test('an admin schedule that lands after the acceptance was planned is refused under the acceptance lock', async () => {
    const id = await offer();
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
    const db = appContext().asyncDb;
    const plan = await planAcceptance(db, id, member.id);
    await scheduleDeletionByAdmin(
      { id: ctx.user.id, sessionId: await sessionIdOf(ctx.user.id) },
      member.id,
      member.email
    );

    await expect(completeAcceptance(db, plan, 'Sam')).rejects.toMatchObject({
      statusCode: 409,
      code: 'account_pending_deletion',
    });
    expect(await unmoved(id)).toEqual([ctx.user.id, 'pending']);
  });

  test.skipIf(!ON_POSTGRES)(
    'on Postgres the refusal names the pending deletion the locked write saw, even when the deletion is cancelled before the answer',
    async () => {
      const id = await offer();
      const db = appContext().asyncDb;
      const plan = await planAcceptance(db, id, member.id);
      await scheduleDeletion({ id: member.id, sessionId: await sessionIdOf(member.id) });
      const write = rowLocks.writeUnderLocks;
      const cancelledAfterTheWrite = spyOn(rowLocks, 'writeUnderLocks').mockImplementation(
        async (...args: Parameters<typeof write>) => {
          const rows = await write(...args);
          await clearDeletion(db, member.id);
          return rows as never;
        }
      );
      try {
        await expect(completeAcceptance(db, plan, 'Sam')).rejects.toMatchObject({
          statusCode: 409,
          code: 'account_pending_deletion',
        });
        expect(cancelledAfterTheWrite).toHaveBeenCalledTimes(1);
      } finally {
        cancelledAfterTheWrite.mockRestore();
      }
      expect(
        await ctx.sql.get('SELECT deletion_due_at AS due FROM users WHERE id = ?', [member.id])
      ).toEqual({ due: null });
      expect(await unmoved(id)).toEqual([ctx.user.id, 'pending']);
    }
  );

  test('an offer that changed for another reason keeps its old refusal', async () => {
    const id = await offer();
    const db = appContext().asyncDb;
    const plan = await planAcceptance(db, id, member.id);
    await ctx.sql.run("UPDATE vehicle_transfers SET status = 'cancelled' WHERE id = ?", [id]);

    await expect(completeAcceptance(db, plan, 'Sam')).rejects.toMatchObject({
      statusCode: 409,
      code: 'ConflictError',
    });
    expect(await ownerOf(car)).toBe(ctx.user.id);
  });

  test.skipIf(!ON_POSTGRES)(
    "on Postgres the acceptance locks the recipient's account row after the car, the offer and the shares",
    async () => {
      const id = await offer();
      const { result, live } = await traceStatements(() =>
        member.request('POST', `/api/v1/transfers/${id}/accept`)
      );
      expect(result.status, await result.clone().text()).toBe(200);
      const [lock] = live.sent.filter(
        (text) => text.startsWith('with "locked_0"') && text.includes('from vehicle_transfers')
      );
      const recipient = (lock ?? '').search(
        /"locked_\d+" as \(select 1 from users where id = \$\d+ and \(select count\(\*\) from "locked_\d+"\) >= 0 for share\) select /
      );
      expect(recipient).toBeGreaterThan(-1);
      expect((lock ?? '').indexOf('from vehicle_shares')).toBeLessThan(recipient);
    }
  );
});

describe('the purge and a car handed to the leaver', () => {
  async function handedOver(): Promise<{ id: string; decided: number }> {
    const id = await offer();
    const res = await member.request('POST', `/api/v1/transfers/${id}/accept`);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await ownerOf(car)).toBe(member.id);
    return { id, decided: await decidedSecondOf(id) };
  }

  test('a car accepted after grace start is never deleted: the purge refuses as shared and writes no deletion row', async () => {
    const { decided } = await handedOver();
    await graceFrom(member.id, decided - 60);
    const auditsBefore = await auditsAbout(member.id);
    const due = new Date((decided - 60 + WEEK_SECONDS) * 1000);

    expect(await purgeAccount(member.id, due)).toBe('shared');
    expect((await purgeDueDeletions(due)).shared).toBe(1);
    expect(await ownerOf(car)).toBe(member.id);
    expect(await ctx.sql.get('SELECT id FROM users WHERE id = ?', [member.id])).not.toBeNull();
    expect(await auditsAbout(member.id)).toEqual(auditsBefore);
    expect(auditsBefore).not.toContain('account.deleted');
  });

  test('a car accepted in the same second the grace started is kept too', async () => {
    const { decided } = await handedOver();
    await graceFrom(member.id, decided);

    expect(await purgeAccount(member.id, new Date((decided + WEEK_SECONDS) * 1000))).toBe('shared');
    expect(await ownerOf(car)).toBe(member.id);
  });

  test('a legacy-shaped accepted row with no decision time is kept: the purge refuses as shared', async () => {
    const { id, decided } = await handedOver();
    await ctx.sql.run('UPDATE vehicle_transfers SET decided_at = NULL WHERE id = ?', [id]);
    await graceFrom(member.id, decided + 60);
    const auditsBefore = await auditsAbout(member.id);

    expect(await purgeAccount(member.id, new Date((decided + 60 + WEEK_SECONDS) * 1000))).toBe(
      'shared'
    );
    expect(await ownerOf(car)).toBe(member.id);
    expect(await auditsAbout(member.id)).toEqual(auditsBefore);
  });

  test('an account whose grace start is unknown keeps a car handed to it: the purge refuses as shared', async () => {
    const { decided } = await handedOver();
    const due = decided + WEEK_SECONDS;
    await ctx.sql.run(
      'UPDATE users SET deletion_requested_at = NULL, deletion_due_at = ? WHERE id = ?',
      [due, member.id]
    );

    expect(await purgeAccount(member.id, new Date(due * 1000))).toBe('shared');
    expect(await ownerOf(car)).toBe(member.id);
  });

  test('an acceptance planned before the purge whose move runs after it is refused and leaves the car with its sender', async () => {
    const id = await offer();
    const db = appContext().asyncDb;
    const plan = await planAcceptance(db, id, member.id);
    const requested = Math.floor(Date.now() / 1000) - WEEK_SECONDS - 60;
    await graceFrom(member.id, requested);

    expect(await purgeAccount(member.id)).toBe('purged');
    await expect(completeAcceptance(db, plan, 'Sam')).rejects.toMatchObject({
      statusCode: 409,
      code: 'ConflictError',
    });
    expect(await ownerOf(car)).toBe(ctx.user.id);
    expect(await auditsAbout(member.id)).toEqual(['account.deleted']);
  });

  test.each([
    ['1 minute', 60],
    ['23 hours', 23 * HOUR_SECONDS],
  ])(
    'a legacy-shaped row whose plan time is %s before grace start is kept: the purge refuses as shared',
    async (_label, beforeGrace) => {
      const { decided } = await handedOver();
      const requested = decided + beforeGrace;
      await graceFrom(member.id, requested);
      const auditsBefore = await auditsAbout(member.id);

      expect(await purgeAccount(member.id, new Date((requested + WEEK_SECONDS) * 1000))).toBe(
        'shared'
      );
      expect(await ownerOf(car)).toBe(member.id);
      expect(await auditsAbout(member.id)).toEqual(auditsBefore);
    }
  );

  test('a car accepted 25 hours before grace start is purged with the account as before', async () => {
    const { decided } = await handedOver();
    const requested = decided + 25 * HOUR_SECONDS;
    await graceFrom(member.id, requested);

    expect(await purgeAccount(member.id, new Date((requested + WEEK_SECONDS) * 1000))).toBe(
      'purged'
    );
    expect(await ownerOf(car)).toBeUndefined();
    expect(await auditsAbout(member.id)).toEqual(['account.deleted']);
  });
});

describe('Sign out everywhere and the admin schedule share one lock order', () => {
  const pg = new PgDialect();

  async function accountRowsLocked(run: () => Promise<Response>): Promise<string[]> {
    const locks = spyOn(rowLocks, 'lockAll');
    try {
      const res = await run();
      expect(res.status, await res.clone().text()).toBe(200);
      return locks.mock.calls.flatMap(([, targets]) =>
        targets.flatMap(({ rows }) => {
          const query = pg.sqlToQuery(rows);
          return query.sql.startsWith('select 1 from "users"') ? query.params.map(String) : [];
        })
      );
    } finally {
      locks.mockRestore();
    }
  }

  for (const prefix of ['aaa-lock-order', 'zzz-lock-order']) {
    test(`both lock the caller's and the account's rows in id order (${prefix})`, async () => {
      await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
      const target = await createInvitee(ctx, prefix);
      const inIdOrder = [ctx.user.id, target.id].sort();

      expect(
        await accountRowsLocked(() =>
          ctx.authed('POST', `/api/v1/admin/users/${target.id}/sessions/end`)
        )
      ).toEqual(inIdOrder);
      expect(
        await accountRowsLocked(() =>
          ctx.authed('POST', `/api/v1/admin/users/${target.id}/deletion`, {
            confirm: target.email,
          })
        )
      ).toEqual(inIdOrder);
    });
  }

  test.skipIf(!ON_POSTGRES)(
    'on Postgres Sign out everywhere takes the account money lock, then both account rows, then the sessions',
    async () => {
      await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
      const { result, live } = await traceStatements(() =>
        ctx.authed('POST', `/api/v1/admin/users/${member.id}/sessions/end`)
      );
      expect(result.status, await result.clone().text()).toBe(200);
      const begin = live.sent.indexOf('BEGIN');
      const [money, rows] = live.sent.slice(begin + 1, begin + 3);
      const ended = live.sent.findIndex((text) => text.startsWith('delete from "sessions"'));

      expect(money).toMatch(/^select pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)$/);
      expect(rows).toBe(
        'with "locked_0" as (select 1 from "users" where "users"."id" = $1 for key share), "locked_1" as (select 1 from "users" where "users"."id" = $2 and (select count(*) from "locked_0") >= 0 for key share) select (select count(*) from "locked_0"), (select count(*) from "locked_1")'
      );
      expect(ended).toBeGreaterThan(begin + 2);
      expect(live.sent.slice(begin + 1, ended).join('\n')).not.toMatch(/"sessions"/);
    }
  );
});
