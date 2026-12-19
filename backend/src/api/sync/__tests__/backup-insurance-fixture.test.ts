import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { ZipArchive } from '../../../test-helpers/zip-archive';
import { restoreService } from '../restore';

const FIXTURE_DIR = join(import.meta.dir, 'fixtures', 'backup-4.0.0-insurance');
const FIXTURE_SHA256 = '2c3b5ab6658a680dcbe19e0b95a2e77b0125694619eab99cbcd22402b270ce27';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const fixtureFiles = () => readdirSync(FIXTURE_DIR).sort();

function fixtureZip(): Buffer {
  const zip = new ZipArchive();
  for (const name of fixtureFiles()) zip.addFile(name, readFileSync(join(FIXTURE_DIR, name)));
  return zip.toBuffer();
}

const rows = (statement: string) =>
  ctx.sql
    .all(statement)
    .then((list) =>
      (list as Record<string, unknown>[]).map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([key, value]) => [
            key,
            typeof value === 'bigint' || (typeof value === 'string' && /^\d+$/.test(value))
              ? Number(value)
              : value === true || value === false
                ? Number(value)
                : value,
          ])
        )
      )
    );

describe('the frozen 4.0.0 insurance backup fixture', () => {
  test('is unchanged: add a new fixture for a new format instead of editing this one', () => {
    const hash = createHash('sha256');
    for (const name of fixtureFiles()) {
      hash.update(`${name}\0`);
      hash.update(readFileSync(join(FIXTURE_DIR, name)));
      hash.update('\0');
    }
    expect(hash.digest('hex')).toBe(FIXTURE_SHA256);
  });

  test('restores the policy contacts, term plan and totals, car shares, coverages, drivers and discounts', async () => {
    const result = await restoreService.restoreFromBackup(ctx.user.id, fixtureZip(), 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);

    expect(
      await rows(
        'SELECT policy_number, agent_name, claims_phone, roadside_phone, portal_url, renewal_reminder FROM insurance_policies'
      )
    ).toEqual([
      {
        policy_number: 'AC-100',
        agent_name: 'Robin',
        claims_phone: '555-0199',
        roadside_phone: '555-0123',
        portal_url: 'https://acme.example/login',
        renewal_reminder: 1,
      },
    ]);
    expect(
      await rows(
        'SELECT status, premium_total, payment_plan, fees_total, refund_total, coverage_notes FROM insurance_terms'
      )
    ).toEqual([
      {
        status: 'cancelled',
        premium_total: 90000,
        payment_plan: 'monthly',
        fees_total: 1500,
        refund_total: 12000,
        coverage_notes: 'Glass included',
      },
    ]);
    expect(
      await rows(
        'SELECT premium_amount, lienholder FROM insurance_term_vehicles ORDER BY premium_amount DESC'
      )
    ).toEqual([
      { premium_amount: 60000, lienholder: 'First Bank' },
      { premium_amount: 30000, lienholder: null },
    ]);
    expect(
      await rows('SELECT id, code, deductible, from_before FROM insurance_coverages ORDER BY id')
    ).toEqual([
      { id: 'cov-bi', code: 'bi', deductible: null, from_before: 0 },
      { id: 'cov-col', code: 'collision', deductible: 50000, from_before: 0 },
      { id: 'cov-rent', code: 'rental', deductible: null, from_before: 0 },
      { id: 'legacy-ded-term-1', code: 'other', deductible: 25000, from_before: 1 },
    ]);
    expect(
      await rows('SELECT name, excluded FROM insurance_policy_drivers ORDER BY position')
    ).toEqual([
      { name: 'Sam', excluded: 0 },
      { name: 'Alex', excluded: 1 },
    ]);
    expect(await rows('SELECT label, amount FROM insurance_term_discounts')).toEqual([
      { label: 'Multi-car', amount: 7550 },
    ]);
  });
});
