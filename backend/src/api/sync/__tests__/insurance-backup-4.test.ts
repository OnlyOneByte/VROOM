import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { backupService, upgradeBackupTables } from '../backup';
import { restoreService } from '../restore';

const BACKFILL = readFileSync(
  join(
    import.meta.dir,
    ON_POSTGRES
      ? '../../../../drizzle-pg/0032_insurance_schema_b_backfill.sql'
      : '../../../../drizzle/0060_insurance_schema_b_backfill.sql'
  ),
  'utf8'
)
  .split('--> statement-breakpoint')
  .map((statement) => statement.trim())
  .filter(Boolean);

type Row = Record<string, unknown>;

let ctx: TestApp;
let v1: string;
let v2: string;
let termIds: string[];
let policyId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  v1 = await seedVehicle(ctx, { make: 'Honda', model: 'Fit', year: 2020 });
  v2 = await seedVehicle(ctx, { make: 'Mazda', model: '3', year: 2021 });
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    terms: [
      {
        startDate: '2023-01-01',
        endDate: '2024-01-01',
        policyNumber: 'OLD-1',
        agentName: 'Pat',
        totalCost: 1000.01,
        premiumFrequency: 'Semi-Annual',
        deductibleAmount: 500,
        vehicleCoverage: { vehicleIds: [v1, v2] },
      },
      {
        startDate: '2024-01-01',
        endDate: '2024-07-01',
        policyNumber: 'NEW-2',
        agentPhone: '555-0100',
        totalCost: 600,
        premiumFrequency: 'Semi-Annual',
        coverageLimit: 100000,
        coverageDescription: 'Full cover',
        vehicleCoverage: { vehicleIds: [v1] },
      },
    ],
  });
  const body =
    await json<DataEnvelope<{ id: string; terms: { id: string; startDate: string }[] }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  policyId = body.data.id;
  termIds = [...body.data.terms]
    .sort((a, b) => a.startDate.localeCompare(b.startDate))
    .map((term) => term.id);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const plain = (value: unknown): unknown =>
  value instanceof Date
    ? Math.floor(value.getTime() / 1000)
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)
      ? Math.floor(new Date(value).getTime() / 1000)
      : typeof value === 'bigint'
        ? Number(value)
        : (value ?? null);

const pick = (rows: Row[] | undefined, fields: string[], key: (row: Row) => string) =>
  Object.fromEntries(
    (rows ?? []).map((row) => [key(row), Object.fromEntries(fields.map((f) => [f, plain(row[f])]))])
  );

const STRUCTURED = {
  insurance: ['policyNumber', 'agentName', 'agentPhone', 'agentEmail'],
  insuranceTerms: [
    'premiumTotal',
    'paymentPlan',
    'firstDueDate',
    'coverageNotes',
    'policyNumberOverride',
  ],
  insuranceTermVehicles: ['premiumAmount'],
  insuranceCoverages: ['termId', 'vehicleId', 'code', 'deductible', 'limitAmount', 'label'],
};

function structured(tables: Record<string, Row[] | undefined>) {
  return {
    policies: pick(tables.insurance, STRUCTURED.insurance, (row) => String(row.id)),
    terms: pick(tables.insuranceTerms, STRUCTURED.insuranceTerms, (row) => String(row.id)),
    cars: pick(
      tables.insuranceTermVehicles,
      STRUCTURED.insuranceTermVehicles,
      (row) => `${row.termId}/${row.vehicleId}`
    ),
    coverages: pick(tables.insuranceCoverages, STRUCTURED.insuranceCoverages, (row) =>
      String(row.id)
    ),
  };
}

async function backupTables(): Promise<Record<string, Row[]>> {
  return JSON.parse(JSON.stringify(await backupService.createBackup(ctx.user.id)));
}

async function restore(zip: Buffer, mode: 'replace' | 'merge' = 'replace') {
  const result = await restoreService.restoreFromBackup(ctx.user.id, zip, mode);
  expect(result.success, JSON.stringify(result)).toBe(true);
  return result;
}

const seedStructured = async () => {
  const [first = '', second = ''] = termIds;
  const run = (statement: string, params: (string | number)[]) => ctx.sql.run(statement, params);
  await run(
    "INSERT INTO insurance_coverages (id, term_id, code, deductible) VALUES ('cov-col', ?, 'collision', 50000)",
    [first]
  );
  await run(
    "INSERT INTO insurance_coverages (id, term_id, vehicle_id, code, limit_per_day) VALUES ('cov-rent', ?, ?, 'rental', 4000)",
    [first, v2]
  );
  await run(
    "INSERT INTO insurance_coverages (id, term_id, code, limit_per_person, limit_per_accident) VALUES ('cov-bi', ?, 'bi', 10000000, 30000000)",
    [second]
  );
  await run(
    "INSERT INTO insurance_policy_drivers (id, policy_id, name, relationship, position) VALUES ('drv-1', ?, 'Sam', 'spouse', 1)",
    [policyId]
  );
  await run(
    "INSERT INTO insurance_term_discounts (id, term_id, label, amount) VALUES ('disc-1', ?, 'Multi-car', 7550)",
    [second]
  );
};

const structuredRows = async () => ({
  coverages: await ctx.sql.all(
    'SELECT id, term_id, vehicle_id, code, limit_per_person, limit_per_accident, limit_per_day, deductible FROM insurance_coverages ORDER BY id'
  ),
  drivers: await ctx.sql.all(
    'SELECT id, policy_id, name, relationship, position FROM insurance_policy_drivers ORDER BY id'
  ),
  discounts: await ctx.sql.all(
    'SELECT id, term_id, label, amount FROM insurance_term_discounts ORDER BY id'
  ),
});

describe('insurance in backup format 4.0', () => {
  test('a 3.x backup is filled in the same way the migration fills existing terms', async () => {
    const before = await backupTables();
    const upgraded = upgradeBackupTables('3.3.0', before);

    for (const statement of BACKFILL) await ctx.sql.run(statement);
    const migrated = await backupTables();

    expect(structured(upgraded)).toEqual(structured(migrated));
    expect(Object.keys(structured(migrated).coverages).length).toBe(2);
    expect(structured(migrated).terms[termIds[0] ?? '']).toMatchObject({
      paymentPlan: 'two_pay',
      policyNumberOverride: 'OLD-1',
    });
  });

  test('a 4.0 backup is restored as it is, without being filled in again', async () => {
    const tables = await backupTables();
    expect(upgradeBackupTables('4.0.0', tables)).toEqual(tables);
  });

  test('coverages, named drivers and discounts survive a backup and a replace restore', async () => {
    await seedStructured();
    const before = await structuredRows();
    const zip = await backupService.exportAsZip(ctx.user.id);
    await ctx.sql.run('DELETE FROM insurance_policies WHERE id = ?', [policyId]);
    expect((await structuredRows()).coverages).toEqual([]);

    const result = await restore(zip);

    expect(result.imported).toMatchObject({
      insuranceCoverages: before.coverages.length,
      insurancePolicyDrivers: 1,
      insuranceTermDiscounts: 1,
    });
    expect(await structuredRows()).toEqual(before);
  });

  test('a merge restore keeps what is there and adds what is missing', async () => {
    await seedStructured();
    const zip = await backupService.exportAsZip(ctx.user.id);
    await ctx.sql.run("DELETE FROM insurance_term_discounts WHERE id = 'disc-1'");
    await ctx.sql.run("UPDATE insurance_policy_drivers SET name = 'Sam Lee' WHERE id = 'drv-1'");

    await restore(zip, 'merge');

    const rows = await structuredRows();
    expect(rows.discounts).toHaveLength(1);
    expect(rows.drivers).toEqual([expect.objectContaining({ id: 'drv-1', name: 'Sam Lee' })]);
  });

  test('a merge restore leaves out car coverages for a car taken off its term since the backup', async () => {
    await seedStructured();
    const zip = await backupService.exportAsZip(ctx.user.id);
    await ctx.sql.run("DELETE FROM insurance_coverages WHERE id = 'cov-rent'");
    await ctx.sql.run('DELETE FROM insurance_term_vehicles WHERE term_id = ? AND vehicle_id = ?', [
      termIds[0] ?? '',
      v2,
    ]);

    await restore(zip, 'merge');

    const ids = (await structuredRows()).coverages.map((row) => (row as { id: string }).id);
    expect(ids).not.toContain('cov-rent');
    expect(ids).toContain('cov-col');
  });

  test.each([
    [
      'a coverage on a car its term does not cover',
      (data: Record<string, Row[]>) => {
        const row = data.insuranceCoverages?.find((r) => r.id === 'cov-bi');
        if (row) row.vehicleId = v2;
      },
    ],
    [
      'a coverage on a term that is not in the backup',
      (data: Record<string, Row[]>) => {
        const row = data.insuranceCoverages?.find((r) => r.id === 'cov-col');
        if (row) row.termId = 'missing-term';
      },
    ],
    [
      'the same coverage twice on one term',
      (data: Record<string, Row[]>) => {
        const row = data.insuranceCoverages?.find((r) => r.id === 'cov-col');
        data.insuranceCoverages?.push({ ...row, id: 'cov-col-2' });
      },
    ],
    [
      'a driver on a policy that is not in the backup',
      (data: Record<string, Row[]>) => {
        const row = data.insurancePolicyDrivers?.[0];
        if (row) row.policyId = 'missing-policy';
      },
    ],
    [
      'a discount on a term that is not in the backup',
      (data: Record<string, Row[]>) => {
        const row = data.insuranceTermDiscounts?.[0];
        if (row) row.termId = 'missing-term';
      },
    ],
  ])('a backup with %s is refused', async (_name, corrupt) => {
    await seedStructured();
    const parsed = await backupService.parseZipBackup(await backupService.exportAsZip(ctx.user.id));
    corrupt(parsed as unknown as Record<string, Row[]>);

    expect(backupService.validateBackupData(parsed).valid).toBe(false);
  });

  test('a 3.x backup in a no-decimal currency gets its car shares in whole units that add up', async () => {
    const tables = await backupTables();
    const upgraded = upgradeBackupTables('3.0.0', {
      ...tables,
      userPreferences: [{ ...tables.userPreferences?.[0], currencyUnit: 'JPY' }],
    });
    const shares = (upgraded.insuranceTermVehicles ?? [])
      .filter((row) => row.termId === termIds[0])
      .map((row) => Number(row.premiumAmount));
    expect(shares.reduce((sum, amount) => sum + amount, 0)).toBe(1000);
  });
});
