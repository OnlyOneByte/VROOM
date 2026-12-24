import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type DataEnvelope, json, useTestApp } from '../../../test-helpers/http-client';
import { ZipArchive } from '../../../test-helpers/zip-archive';
import { restoreService } from '../restore';

const PRE_ATTRIBUTION = {
  dir: join(import.meta.dir, 'fixtures', 'backup-4.0.0-expenses'),
  sha256: '5a73f12718775a639c05f9dcc80917f59a88b95378976b4e3c0095de8b0b9a8c',
};
const WITH_ATTRIBUTION = {
  dir: join(import.meta.dir, 'fixtures', 'backup-4.1.0-former-member'),
  sha256: '6008a71b5344ec1e83e39dbb69fe44712127317d80098e8349261059e3ab2964',
};
const LEFT_AT = '2026-03-01T12:00:00.000Z';
const LEFT_AT_SECONDS = Date.parse(LEFT_AT) / 1000;

const app = useTestApp();

type Fixture = typeof PRE_ATTRIBUTION;
type Row = Record<string, unknown>;

const fixtureFiles = (fixture: Fixture) => readdirSync(fixture.dir).sort();

function fixtureHash(fixture: Fixture): string {
  const hash = createHash('sha256');
  for (const name of fixtureFiles(fixture)) {
    hash.update(`${name}\0`);
    hash.update(readFileSync(join(fixture.dir, name)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function fixtureZip(fixture: Fixture): Buffer {
  const zip = new ZipArchive();
  for (const name of fixtureFiles(fixture)) {
    zip.addFile(name, readFileSync(join(fixture.dir, name)));
  }
  return zip.toBuffer();
}

async function restore(fixture: Fixture): Promise<void> {
  const result = await restoreService.restoreFromBackup(
    app().user.id,
    fixtureZip(fixture),
    'replace'
  );
  expect(result.success, JSON.stringify(result)).toBe(true);
}

async function storedExpenses(): Promise<Row[]> {
  const rows = (await app().sql.all(
    `SELECT id, vehicle_id, expense_amount, group_id, created_by_deleted_at
     FROM expenses ORDER BY id`
  )) as Row[];
  return rows.map((row) => ({
    id: row.id,
    vehicle_id: row.vehicle_id,
    expense_amount: Number(row.expense_amount),
    group_id: row.group_id,
    created_by_deleted_at:
      row.created_by_deleted_at == null ? null : Number(row.created_by_deleted_at),
  }));
}

async function shown(expenseId: string): Promise<unknown> {
  const res = await app().authed('GET', `/api/v1/expenses/${expenseId}`);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Row>>(res)).data.createdByDeletedAt;
}

async function shownOnLegs(groupId: string): Promise<unknown[]> {
  const res = await app().authed('GET', `/api/v1/expenses/split/${groupId}`);
  expect(res.status).toBe(200);
  const legs = (await json<DataEnvelope<{ siblings: Row[] }>>(res)).data.siblings;
  return legs.map((leg) => leg.createdByDeletedAt);
}

describe('the frozen 4.0.0 expenses backup fixture, from before the former-member column', () => {
  test('is unchanged: add a new fixture for a new format instead of editing this one', () => {
    expect(fixtureHash(PRE_ATTRIBUTION)).toBe(PRE_ATTRIBUTION.sha256);
  });

  test('restores every expense with no former-member attribution', async () => {
    await restore(PRE_ATTRIBUTION);
    expect(await storedExpenses()).toEqual([
      {
        id: 'exp-leg-1',
        vehicle_id: 'veh-1',
        expense_amount: 1500,
        group_id: 'grp-1',
        created_by_deleted_at: null,
      },
      {
        id: 'exp-leg-2',
        vehicle_id: 'veh-2',
        expense_amount: 1500,
        group_id: 'grp-1',
        created_by_deleted_at: null,
      },
      {
        id: 'exp-own',
        vehicle_id: 'veh-1',
        expense_amount: 4500,
        group_id: null,
        created_by_deleted_at: null,
      },
    ]);
    expect(await shown('exp-own')).toBeNull();
    expect(await shownOnLegs('grp-1')).toEqual([null, null]);
  });
});

describe('the frozen 4.1.0 former-member backup fixture', () => {
  test('is unchanged: add a new fixture for a new format instead of editing this one', () => {
    expect(fixtureHash(WITH_ATTRIBUTION)).toBe(WITH_ATTRIBUTION.sha256);
  });

  test('restores the attribution on the expenses that carry it and none on the rest', async () => {
    await restore(WITH_ATTRIBUTION);
    expect(await storedExpenses()).toEqual([
      {
        id: 'exp-former',
        vehicle_id: 'veh-2',
        expense_amount: 3800,
        group_id: null,
        created_by_deleted_at: LEFT_AT_SECONDS,
      },
      {
        id: 'exp-leg-1',
        vehicle_id: 'veh-1',
        expense_amount: 1500,
        group_id: 'grp-1',
        created_by_deleted_at: LEFT_AT_SECONDS,
      },
      {
        id: 'exp-leg-2',
        vehicle_id: 'veh-2',
        expense_amount: 1500,
        group_id: 'grp-1',
        created_by_deleted_at: LEFT_AT_SECONDS,
      },
      {
        id: 'exp-own',
        vehicle_id: 'veh-1',
        expense_amount: 4500,
        group_id: null,
        created_by_deleted_at: null,
      },
    ]);
    expect(await shown('exp-former')).toBe(LEFT_AT);
    expect(await shown('exp-own')).toBeNull();
    expect(await shownOnLegs('grp-1')).toEqual([LEFT_AT, LEFT_AT]);
  });
});
