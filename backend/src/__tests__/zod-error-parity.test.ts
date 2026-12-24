import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { join } from 'node:path';
import type { ZodType } from 'zod';
import { settlementSchema } from '../api/drivers/ledger';
import { rulesSchema } from '../api/drivers/split';
import {
  createSplitExpenseSchema,
  expectedUpdatedAtSchema,
  tagElementSchema,
  updateSplitSchema,
} from '../api/expenses/validation';
import { createClaimSchema, updateClaimSchema } from '../api/insurance/claims-validation';
import {
  createPolicySchema,
  createTermSchema,
  updateTermSchema,
} from '../api/insurance/validation';
import { odometerCreateSchema } from '../api/odometer/routes';
import { GEO_PROVIDERS } from '../api/providers/domains/geo/registry';
import { LLM_PROVIDERS } from '../api/providers/domains/llm/registry';
import { STORAGE_PROVIDERS } from '../api/providers/domains/storage/registry';
import { VISION_PROVIDERS } from '../api/providers/domains/vlm/registry';
import {
  assertMergedReminderValid,
  createReminderSchema,
  updateReminderSchema,
} from '../api/reminders/validation';
import { backupConfigSchema, storageConfigSchema } from '../api/settings/validation';
import {
  createTripSchema,
  endDraftSchema,
  startDraftSchema,
  updateTripSchema,
} from '../api/trips/validation';
import { archiveVehicleSchema } from '../api/vehicles/routes';
import { oidcProviderIdsSchema } from '../config';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../test-helpers/http-client';
import { seedVehicle } from '../test-helpers/seed';
import CASES from '../test-helpers/zod-error-parity-cases.json';
import { storagePathSchema } from '../utils/paths';
import { unitPreferencesSchema } from '../utils/unit-preferences-schema';
import { dateInput } from '../utils/validation';

const EXPECTED: Record<string, unknown> = CASES;
const BACKEND_ROOT = join(import.meta.dir, '../..');
const FROZEN_NOW = new Date('2025-03-15T12:00:00.000Z');
const FUTURE_DAY = '2025-06-01';
const term = {
  startDate: '2024-01-01',
  endDate: '2024-12-31',
  vehicleCoverage: { vehicleIds: ['v1'] },
};
const reminder = {
  name: 'Oil',
  type: 'notification',
  frequency: 'monthly',
  startDate: '2024-01-01',
  vehicleIds: ['v1'],
};
const PHOTO_CATEGORIES = [
  'vehicle_photos',
  'expense_receipts',
  'insurance_docs',
  'odometer_readings',
];
const category = { enabled: true, folderPath: 'a' };
const tooManyProviders = Object.fromEntries(
  Array.from({ length: 21 }, (_, i) => [
    `p${i}`,
    { enabled: true, folderPath: 'a', retentionCount: 1 },
  ])
);

const SCHEMA_CASES: Record<string, [ZodType, unknown]> = {
  'unit preferences: bad enums': [
    unitPreferencesSchema,
    { distanceUnit: 'feet', volumeUnit: 1, chargeUnit: null },
  ],
  'unit preferences: valid': [
    unitPreferencesSchema,
    { distanceUnit: 'miles', volumeUnit: 'liters', chargeUnit: 'kwh' },
  ],
  'storage path: traversal': [storagePathSchema, '../etc'],
  'storage path: valid': [storagePathSchema, 'a/b'],
  'date input: out of range': [dateInput, '1800-01-01'],
  'archive vehicle: sale price without date': [archiveVehicleSchema, { salePrice: 1000 }],
  'archive vehicle: valid sale': [archiveVehicleSchema, { soldAt: '2024-01-01', salePrice: 1000 }],
  'odometer: future date': [odometerCreateSchema, { odometer: 10, recordedAt: FUTURE_DAY }],
  'trip create: ends reversed, half point, future': [
    createTripSchema,
    {
      vehicleId: 'v',
      startOdometer: 20,
      endOdometer: 10,
      purpose: 'business',
      tripDate: FUTURE_DAY,
      startLatE6: 1,
    },
  ],
  'trip create: ends reversed': [
    createTripSchema,
    {
      vehicleId: 'v',
      startOdometer: 20,
      endOdometer: 10,
      purpose: 'business',
      tripDate: '2024-01-01',
    },
  ],
  'trip create: half point': [
    createTripSchema,
    {
      vehicleId: 'v',
      startOdometer: 1,
      endOdometer: 10,
      purpose: 'business',
      tripDate: '2024-01-01',
      startLatE6: 1,
    },
  ],
  'trip start draft: future moment': [
    startDraftSchema,
    { vehicleId: 'v', startOdometer: 1, purpose: 'business', startedAt: `${FUTURE_DAY}T00:00:00Z` },
  ],
  'trip start draft: half point': [
    startDraftSchema,
    { vehicleId: 'v', startOdometer: 1, purpose: 'business', startLatE6: 1 },
  ],
  'trip end draft: half point': [
    endDraftSchema,
    { vehicleId: 'v', endOdometer: 1, tripDate: '2024-01-01', endLatE6: 1 },
  ],
  'trip update: one end only': [updateTripSchema, { startLatE6: 1, startLngE6: 2 }],
  'trip update: future date': [updateTripSchema, { tripDate: FUTURE_DAY }],
  'claim update: empty': [updateClaimSchema, {}],
  'claim create: bad': [createClaimSchema, { claimDate: 'nope' }],
  'term create: end before start': [createTermSchema, { ...term, endDate: '2023-01-01' }],
  'term create: bad agent email': [createTermSchema, { ...term, agentEmail: 'nope' }],
  'term create: agent email not a string': [createTermSchema, { ...term, agentEmail: 5 }],
  'term create: valid': [createTermSchema, { ...term, agentEmail: 'a@b.co' }],
  'policy create: bad agent email': [
    createPolicySchema,
    { company: 'Acme', terms: [{ ...term, agentEmail: 'x' }] },
  ],
  'term update: end before start, bad email': [
    updateTermSchema,
    { startDate: '2024-02-01', endDate: '2024-01-01', agentEmail: 'nope' },
  ],
  'term update: email not a string': [updateTermSchema, { agentEmail: 5 }],
  'term update: email cleared': [updateTermSchema, { agentEmail: null }],
  'tag: separator': [tagElementSchema, 'a;b'],
  'split create: fuel, bad percentages, half source': [
    createSplitExpenseSchema,
    {
      splitConfig: { method: 'percentage', allocations: [{ vehicleId: 'v1', percentage: 40 }] },
      category: 'fuel',
      date: '2024-01-01',
      totalAmount: 10,
      sourceType: 'financing',
    },
  ],
  'split create: absolute mismatch': [
    createSplitExpenseSchema,
    {
      splitConfig: { method: 'absolute', allocations: [{ vehicleId: 'v1', amount: 4 }] },
      category: 'maintenance',
      date: '2024-01-01',
      totalAmount: 10,
    },
  ],
  'split update: total out of range, bad expectedUpdatedAt': [
    updateSplitSchema,
    {
      splitConfig: { method: 'absolute', allocations: [{ vehicleId: 'v1', amount: 0 }] },
      expectedUpdatedAt: 'x',
    },
  ],
  'expectedUpdatedAt: not a date-time': [expectedUpdatedAtSchema, '2024-01-01'],
  'expectedUpdatedAt: not a string': [expectedUpdatedAtSchema, 5],
  'expectedUpdatedAt: offset accepted': [expectedUpdatedAtSchema, '2024-01-01T10:00:00+02:00'],
  'reminder create: custom without interval, expense without category': [
    createReminderSchema,
    { ...reminder, type: 'expense', frequency: 'custom' },
  ],
  'reminder create: interval over bound, dates reversed': [
    createReminderSchema,
    {
      ...reminder,
      frequency: 'custom',
      intervalValue: 100000,
      intervalUnit: 'day',
      endDate: '2023-01-01',
    },
  ],
  'reminder create: mileage without interval, two cars': [
    createReminderSchema,
    { ...reminder, triggerMode: 'mileage', vehicleIds: ['v1', 'v2'] },
  ],
  'reminder create: fuel split, wrong cars, bad percentages': [
    createReminderSchema,
    {
      ...reminder,
      type: 'expense',
      expenseCategory: 'fuel',
      expenseAmount: 10,
      expenseSplitConfig: {
        method: 'percentage',
        allocations: [{ vehicleId: 'v9', percentage: 10 }],
      },
    },
  ],
  'reminder update: absolute split mismatch': [
    updateReminderSchema,
    {
      vehicleIds: ['v1'],
      expenseAmount: 10,
      expenseSplitConfig: { method: 'absolute', allocations: [{ vehicleId: 'v1', amount: 3 }] },
    },
  ],
  'storage config: too many providers': [
    storageConfigSchema,
    {
      providerCategories: Object.fromEntries(
        Array.from({ length: 21 }, (_, i) => [
          `p${i}`,
          Object.fromEntries(PHOTO_CATEGORIES.map((c) => [c, category])),
        ])
      ),
    },
  ],
  'backup config: too many providers': [backupConfigSchema, { providers: tooManyProviders }],
  'backup config: bad lastBackupAt': [
    backupConfigSchema,
    {
      providers: {
        p: { enabled: true, folderPath: 'a', retentionCount: 1, lastBackupAt: '2024-01-01' },
      },
    },
  ],
  'backup config: lastBackupAt not a string': [
    backupConfigSchema,
    { providers: { p: { enabled: true, folderPath: 'a', retentionCount: 1, lastBackupAt: 5 } } },
  ],
  'backup config: valid lastBackupAt': [
    backupConfigSchema,
    {
      providers: {
        p: {
          enabled: true,
          folderPath: 'a',
          retentionCount: 1,
          lastBackupAt: '2024-01-01T00:00:00Z',
        },
      },
    },
  ],
  'settlement: pays themselves': [
    settlementSchema,
    { fromDriverId: 'd1', toDriverId: 'd1', amount: 5, date: '2024-01-01T00:00:00Z' },
  ],
  'driver rules: fixed shares off': [
    rulesSchema,
    { running: { kind: 'fixed', shares: { a: 30 } }, ownership: { kind: 'payer' } },
  ],
  'oidc ids: reserved word': [oidcProviderIdsSchema, 'link'],
  'oidc ids: duplicate': [oidcProviderIdsSchema, 'corp,corp'],
  's3 config: empty': [STORAGE_PROVIDERS.s3.config.schema, {}],
  's3 config: wrong types': [
    STORAGE_PROVIDERS.s3.config.schema,
    { endpoint: 5, bucket: null, region: '' },
  ],
  'webdav config: empty': [STORAGE_PROVIDERS.webdav.config.schema, {}],
  'geocoder config: empty': [GEO_PROVIDERS.nominatim.config.schema, {}],
  'vision config: base url needed': [
    VISION_PROVIDERS['openai-compatible'].config.schema,
    { model: 5 },
  ],
  'llm config: empty': [LLM_PROVIDERS['openai-compatible'].config.schema, {}],
};

function parseOutcome(schema: ZodType, input: unknown): unknown {
  const result = schema.safeParse(input);
  return JSON.parse(
    JSON.stringify(
      result.success
        ? { success: true, data: result.data }
        : { success: false, issues: result.error.issues }
    )
  );
}

function mergedReminderOutcome(): unknown {
  try {
    assertMergedReminderValid({ ...reminder, startDate: '2024-01-01', endDate: '2023-01-01' });
    return { thrown: false };
  } catch (error) {
    return JSON.parse(
      JSON.stringify({ thrown: true, issues: (error as { issues: unknown }).issues })
    );
  }
}

const startupCases: Record<string, Record<string, string>> = {
  'env: TRUSTED_CLIENT_IP_HEADER': { TRUSTED_CLIENT_IP_HEADER: 'not a header' },
  'env: RATE_LIMIT_STORE_URL': { RATE_LIMIT_STORE_URL: 'http://example.com' },
  'env: RATE_LIMIT_STORE_PREFIX': { RATE_LIMIT_STORE_PREFIX: 'bad prefix!' },
};

function startupOutcome(env: Record<string, string>): unknown {
  const result = Bun.spawnSync(
    [process.execPath, '--env-file=/dev/null', '-e', "await import('./src/config')"],
    { cwd: BACKEND_ROOT, env: { PATH: process.env.PATH ?? '', DATABASE_URL: ':memory:', ...env } }
  );
  const lines = result.stderr
    .toString()
    .split('\n')
    .filter((line) => line.startsWith('❌') || line.startsWith('  - '));
  return { exitCode: result.exitCode, lines };
}

type Http = (ctx: TestApp, vehicleId: string) => Promise<Response>;

const LATER = '2024-02-01T00:00:00Z';
const EARLIER = '2024-01-01T00:00:00Z';

const HTTP_CASES: Record<string, Http> = {
  'http: admin invite with bad email': (ctx) =>
    ctx.authed('POST', '/api/v1/admin/invites', { email: ' NOT AN EMAIL ' }),
  'http: admin invite with email not a string': (ctx) =>
    ctx.authed('POST', '/api/v1/admin/invites', { email: 5 }),
  'http: share invite with bad email': (ctx, vehicleId) =>
    ctx.authed('POST', '/api/v1/shares', { vehicleId, email: 'nope', level: 'viewer' }),
  'http: share invite with email not a string': (ctx, vehicleId) =>
    ctx.authed('POST', '/api/v1/shares', { vehicleId, email: 5, level: 'viewer' }),
  'http: provider with bad domain and nonce': (ctx) =>
    ctx.authed('POST', '/api/v1/providers', {
      domain: 'nope',
      providerType: 'x',
      displayName: 'd',
      credentials: {},
      nonce: 'not-a-uuid',
    }),
  'http: restore job id not a uuid': (ctx) =>
    ctx.authed('GET', '/api/v1/sync/restore/jobs/not-a-uuid'),
  'http: restore upload id not a uuid': (ctx) =>
    ctx.authed('PUT', '/api/v1/sync/restore/uploads/not-a-uuid/parts/0', {}),
  'http: expense with half point and half source': (ctx, vehicleId) =>
    ctx.authed('POST', '/api/v1/expenses', {
      vehicleId,
      category: 'maintenance',
      expenseAmount: 10,
      date: '2024-01-01',
      latE6: 1,
      sourceType: 'financing',
    }),
  'http: expense update with unpaired source': (ctx) =>
    ctx.authed('PUT', '/api/v1/expenses/missing-expense', { sourceType: null }),
  'http: expense update with half point, half source, bad expectedUpdatedAt': (ctx) =>
    ctx.authed('PUT', '/api/v1/expenses/missing-expense', {
      latE6: 1,
      sourceId: 'f1',
      expectedUpdatedAt: 'yesterday',
    }),
  'http: odometer update with half point, future date, bad expectedUpdatedAt': (ctx) =>
    ctx.authed('PUT', '/api/v1/odometer/missing-reading', {
      recordedAt: FUTURE_DAY,
      lngE6: 1,
      expectedUpdatedAt: 'yesterday',
    }),
  'http: odometer with half point and future date': (ctx, vehicleId) =>
    ctx.authed('POST', `/api/v1/odometer/${vehicleId}`, {
      odometer: 10,
      recordedAt: FUTURE_DAY,
      latE6: 1,
    }),
  'http: driver stats with reversed period': (ctx, vehicleId) =>
    ctx.authed('GET', `/api/v1/vehicles/${vehicleId}/drivers/stats?from=${LATER}&to=${EARLIER}`),
  'http: driver backfill with reversed range': (ctx, vehicleId) =>
    ctx.authed('POST', `/api/v1/vehicles/${vehicleId}/drivers/backfill/preview`, {
      mode: 'range',
      driverId: 'd1',
      from: LATER,
      to: EARLIER,
    }),
  'http: cross-vehicle with reversed range': (ctx) =>
    ctx.authed('GET', '/api/v1/analytics/cross-vehicle?startDate=200&endDate=100'),
  'http: quick stats with reversed range': (ctx) =>
    ctx.authed('GET', '/api/v1/analytics/quick-stats?startDate=200&endDate=100'),
  'http: insights with reversed range': (ctx) =>
    ctx.authed('GET', '/api/v1/analytics/insights?start=200&end=100'),
  'http: query with reversed range and bad grouping': (ctx) =>
    ctx.authed('GET', '/api/v1/analytics/query?metric=distance&groupBy=category&start=200&end=100'),
  'http: query items with reversed range and bad grouping': (ctx) =>
    ctx.authed(
      'GET',
      '/api/v1/analytics/query/items?start=200&end=100&metric=distance&groupBy=category'
    ),
};

const EMAIL_BOUNDARIES = [
  ' Guest@Other.invalid ',
  'plain@example.com',
  'first.last+tag@sub.example.co',
  "o'brien@example.io",
  'user_name-1@example-host.io',
  'josé@example.com',
  'user@localhost',
  'a..b@example.com',
  '.lead@example.com',
  'trail.@example.com',
  'user@-host.com',
  'user@host.c',
  'user@[127.0.0.1]',
  'user@123.45.67.89',
  '"quoted"@example.com',
  'user@example.com.',
  'no-at-sign',
  'UPPER@EXAMPLE.COM',
];
const UUID_BOUNDARIES = [
  '123e4567-e89b-12d3-a456-426614174000',
  '123E4567-E89B-12D3-A456-426614174001',
  '00000000-0000-0000-0000-000000000000',
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  '123e4567-e89b-02d3-a456-426614174000',
  '123e4567-e89b-92d3-a456-426614174000',
  '123e4567-e89b-12d3-c456-426614174000',
  '123e4567e89b12d3a456426614174000',
  '123e4567-e89b-12d3-a456-42661417400',
  'not-a-uuid',
];
const DATETIME_BOUNDARIES = [
  '2024-01-01T00:00:00Z',
  '2024-01-01T00:00:00.123456Z',
  '2024-01-01T00:00Z',
  '2024-01-01T00:00:00+02:00',
  '2024-01-01T00:00:00+0200',
  '2024-01-01T00:00:00',
  '2024-01-01',
  '2024-01-01 00:00:00Z',
  '2024-13-01T00:00:00Z',
  '2024-02-30T00:00:00Z',
  '2024-01-01T24:00:00Z',
  '2024-01-01t00:00:00z',
];

type Boundary = (value: string) => unknown;

function boundaryOutcomes(values: string[], outcome: Boundary): unknown {
  return Object.fromEntries(values.map((value) => [value, outcome(value)]));
}

function accepted(schema: ZodType, input: unknown, pick: (data: never) => unknown): unknown {
  const result = schema.safeParse(input);
  return result.success
    ? { accepted: JSON.parse(JSON.stringify(pick(result.data as never))) }
    : 'rejected';
}

const backupWith = (lastBackupAt: string) => ({
  providers: { p: { enabled: true, folderPath: 'a', retentionCount: 1, lastBackupAt } },
});

const FORMAT_SCHEMA_CASES: Record<string, [string[], Boundary]> = {
  'format: term create agentEmail': [
    EMAIL_BOUNDARIES,
    (agentEmail) =>
      accepted(
        createTermSchema,
        { ...term, agentEmail },
        (d: { agentEmail: string }) => d.agentEmail
      ),
  ],
  'format: term update agentEmail': [
    EMAIL_BOUNDARIES,
    (agentEmail) =>
      accepted(updateTermSchema, { agentEmail }, (d: { agentEmail: string }) => d.agentEmail),
  ],
  'format: backup lastBackupAt': [
    DATETIME_BOUNDARIES,
    (value) =>
      accepted(
        backupConfigSchema,
        backupWith(value),
        (d: { providers: { p: { lastBackupAt: string } } }) => d.providers.p.lastBackupAt
      ),
  ],
  'format: expectedUpdatedAt': [
    DATETIME_BOUNDARIES,
    (value) => accepted(expectedUpdatedAtSchema, value, (d: Date) => d),
  ],
};

type HttpBoundary = (ctx: TestApp, vehicleId: string, value: string) => Promise<unknown>;

async function statusAndCode(res: Response): Promise<unknown> {
  const body = (await res.json()) as { error?: { code?: string } };
  return { status: res.status, code: body.error?.code ?? null };
}

const FORMAT_HTTP_CASES: Record<string, [string[], HttpBoundary]> = {
  'format: admin invite email': [
    EMAIL_BOUNDARIES,
    async (ctx, _vehicleId, email) => {
      const res = await ctx.authed('POST', '/api/v1/admin/invites', { email });
      const body = (await res.json()) as { data?: { email?: string }; error?: { code?: string } };
      return {
        status: res.status,
        email: body.data?.email ?? null,
        code: body.error?.code ?? null,
      };
    },
  ],
  'format: share invite email': [
    EMAIL_BOUNDARIES,
    async (ctx, vehicleId, email) =>
      statusAndCode(
        await ctx.authed('POST', '/api/v1/shares', { vehicleId, email, level: 'viewer' })
      ),
  ],
  'format: provider nonce': [
    UUID_BOUNDARIES,
    async (ctx, _vehicleId, nonce) => {
      const res = await ctx.authed('POST', '/api/v1/providers', {
        domain: 'nope',
        providerType: 'x',
        displayName: 'd',
        credentials: {},
        nonce,
      });
      const body = (await res.json()) as {
        error?: { details?: { issues?: { path: (string | number)[] }[] } };
      };
      const paths = body.error?.details?.issues?.map((issue) => issue.path.join('.')) ?? [];
      return { status: res.status, paths };
    },
  ],
  'format: restore job id': [
    UUID_BOUNDARIES,
    async (ctx, _vehicleId, jobId) =>
      statusAndCode(await ctx.authed('GET', `/api/v1/sync/restore/jobs/${jobId}`)),
  ],
  'format: restore upload id': [
    UUID_BOUNDARIES,
    async (ctx, _vehicleId, uploadId) =>
      statusAndCode(
        await ctx.authed('PUT', `/api/v1/sync/restore/uploads/${uploadId}/parts/0`, {})
      ),
  ],
};

const ALL_CASE_NAMES = [
  ...Object.keys(SCHEMA_CASES),
  ...Object.keys(FORMAT_SCHEMA_CASES),
  ...Object.keys(FORMAT_HTTP_CASES),
  'reminder merge: dates reversed',
  ...Object.keys(startupCases),
  ...Object.keys(HTTP_CASES),
].sort();

function expectParity(name: string, actual: unknown): void {
  expect(actual).toEqual(EXPECTED[name]);
}

beforeAll(() => {
  setSystemTime(FROZEN_NOW);
});

afterAll(() => {
  setSystemTime();
});

describe('zod error output matches the captured baseline', () => {
  test('every captured case still runs and every case has a capture', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual(ALL_CASE_NAMES);
  });

  test.each(Object.entries(SCHEMA_CASES))('%s', (name, [schema, input]) => {
    expectParity(name, parseOutcome(schema, input));
  });

  test.each(Object.entries(FORMAT_SCHEMA_CASES))('%s', (name, [values, outcome]) => {
    expectParity(name, boundaryOutcomes(values, outcome));
  });

  test('reminder merge: dates reversed', () => {
    expectParity('reminder merge: dates reversed', mergedReminderOutcome());
  });

  test.each(Object.entries(startupCases))('%s', (name, env) => {
    expectParity(name, startupOutcome(env));
  });
});

describe('zod validation error responses match the captured baseline', () => {
  let ctx: TestApp;
  let vehicleId: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    const { assignServerRole } = await import('../permissions/grants');
    const { appContext } = await import('../app-context');
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
    vehicleId = await seedVehicle(ctx);
  }, SETUP_TIMEOUT_MS);

  afterAll(() => ctx.close());

  test.each(Object.entries(HTTP_CASES))('%s', async (name, send) => {
    const res = await send(ctx, vehicleId);
    expectParity(name, { status: res.status, body: await res.json() });
  });

  test.each(Object.entries(FORMAT_HTTP_CASES))('%s', async (name, [values, outcome]) => {
    const outcomes: Record<string, unknown> = {};
    for (const value of values) outcomes[value] = await outcome(ctx, vehicleId, value);
    expectParity(name, outcomes);
  });
});
