import { expect, type Mock, mock, setSystemTime, spyOn } from 'bun:test';
import * as cuid2 from '@paralleldrive/cuid2';
import { repos } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  requestAs,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import * as photoService from '../../photos/photo-service';
import * as fastWrites from '../fast-writes';
import { insuranceOneStatement } from '../one-statement';
import { ownerPolicyToApi } from '../payload';
import { devApp } from './reference/dev-app';
import { readPolicies as devReadPolicies } from './reference/dev-read';

export const NOW = new Date('2025-06-15T12:00:00.000Z');
export const LATER = new Date('2025-06-16T09:30:00.000Z');
export const PROCESS_ZONE = 'UTC';
export const OWNER = 'parity-owner';
export const CARS = ['car-a', 'car-b', 'car-c'];
export const ARCHIVED_CAR = 'car-archived';
export const STRANGER_CAR = 'car-stranger';
export const ZONE = 'America/New_York';

export type Mode = 'fast' | 'transaction' | 'dev';

const realCuid2 = { ...cuid2 };
const fixedIds = { on: false, issued: [] as string[] };

function nextFixedId(): string {
  const id = `fixed${String(fixedIds.issued.length + 1).padStart(19, '0')}`;
  fixedIds.issued.push(id);
  return id;
}

mock.module('@paralleldrive/cuid2', () => ({
  ...realCuid2,
  createId: () => (fixedIds.on ? nextFixedId() : realCuid2.createId()),
}));

export interface Harness {
  ctx: TestApp;
  request: (method: string, path: string, body?: unknown) => Promise<Response>;
  setupRequest: (method: string, path: string, body: unknown) => Promise<Response>;
  policyId: string;
  termIds: string[];
  claimIds: string[];
  premiumIds: (termId: string) => Promise<string[]>;
}

export interface Outcome {
  status: number;
  body: unknown;
  tables: Record<string, unknown[]>;
  deletedFiles: string[];
  roundTrips: number;
  devPolicy?: unknown;
  seeded: { policyId: string; termIds: string[]; claimIds: string[] };
  createdIds: string[];
}

export type Step = (h: Harness) => Promise<void>;
export type Send = (h: Harness) => Promise<Response>;

const TABLES: Record<string, string> = {
  policies: 'SELECT * FROM insurance_policies ORDER BY company',
  terms: 'SELECT * FROM insurance_terms ORDER BY start_date, end_date, total_cost, policy_number',
  cars: 'SELECT * FROM insurance_term_vehicles ORDER BY position',
  coverages: `SELECT c.* FROM insurance_coverages c JOIN insurance_terms t ON t.id = c.term_id
    ORDER BY t.start_date, c.code, c.label, c.vehicle_id`,
  premiums: `SELECT e.* FROM expenses e LEFT JOIN insurance_terms t ON t.id = e.source_id
    WHERE e.source_type = 'insurance_term' ORDER BY t.start_date, e.vehicle_id, e.expense_amount`,
  claims: 'SELECT * FROM insurance_claims ORDER BY claim_date, claim_type',
  photos: 'SELECT * FROM photos ORDER BY id',
  refs: 'SELECT * FROM photo_refs ORDER BY id',
};

async function tables(ctx: TestApp): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const [name, query] of Object.entries(TABLES)) out[name] = await ctx.sql.all(query);
  return out;
}

export async function newHarness(mode: Mode = 'fast'): Promise<Harness> {
  setSystemTime(NOW);
  const ctx = await createTestApp({ id: OWNER, email: 'owner@parity.test' });
  for (const car of CARS) await seedCar(ctx, car);
  await seedCar(ctx, ARCHIVED_CAR);
  await ctx.sql.run('UPDATE vehicles SET archived_at = ? WHERE id = ?', [
    Math.floor(NOW.getTime() / 1000) - 86_400,
    ARCHIVED_CAR,
  ]);
  await ctx.sql.run('INSERT INTO user_preferences (user_id) VALUES (?)', [ctx.user.id]);
  const other = await createTestAppUser(ctx);
  await seedCar(ctx, STRANGER_CAR, other);
  const { cookie } = await requestAs(ctx, ctx.user.id);
  const app = mode === 'dev' ? devApp : ctx.app;
  return {
    ctx,
    request: (method, path, body) =>
      sendSweepCall(app, cookie, method, path, body === undefined ? {} : { body }),
    setupRequest: (method, path, body) => sendSweepCall(app, cookie, method, path, { body }),
    policyId: '',
    termIds: [],
    claimIds: [],
    premiumIds: async (termId) =>
      (
        (await ctx.sql.all(
          "SELECT id FROM expenses WHERE source_type = 'insurance_term' AND source_id = ? ORDER BY vehicle_id",
          [termId]
        )) as { id: string }[]
      ).map((row) => row.id),
  };
}

async function createTestAppUser(ctx: TestApp): Promise<string> {
  const id = 'stranger-user';
  await ctx.sql.run(
    "INSERT INTO users (id, email, display_name) VALUES (?, 'stranger@example.com', 'Stranger')",
    [id]
  );
  return id;
}

interface PolicyBody {
  id: string;
  terms: { id: string; startDate: string }[];
}

export async function createPolicy(h: Harness, body: unknown): Promise<void> {
  const res = await h.setupRequest('POST', '/api/v1/insurance', body);
  const parsed = await json<DataEnvelope<PolicyBody>>(res);
  expect(res.status, JSON.stringify(parsed)).toBe(201);
  h.policyId = parsed.data.id;
  h.termIds = [...parsed.data.terms]
    .sort((a, b) => a.startDate.localeCompare(b.startDate))
    .map((term) => term.id);
}

export async function fileClaim(h: Harness, body: Record<string, unknown>): Promise<void> {
  const res = await h.setupRequest('POST', `/api/v1/insurance/${h.policyId}/claims`, body);
  const parsed = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(parsed)).toBe(201);
  h.claimIds.push(parsed.data.id);
}

let photoSerial = 0;

export async function attachPhoto(h: Harness, entityType: string, entityId: string): Promise<void> {
  const n = ++photoSerial;
  await h.ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES ('prov-1', ?, 'storage', 'fake', 'Fake storage', 'unused', 'active') ON CONFLICT DO NOTHING`,
    [h.ctx.user.id]
  );
  await h.ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES (?, ?, ?, ?, 'photo.jpg', 'image/jpeg', 1024)`,
    [`photo-${n}`, h.ctx.user.id, entityType, entityId]
  );
  await h.ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES (?, ?, 'prov-1', ?, 'active')`,
    [`ref-${n}`, `photo-${n}`, `files/photo-${n}.jpg`]
  );
}

const STAMP_KEYS = new Set(['createdAt', 'updatedAt', 'created_at', 'updated_at']);

function stampsPresent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stampsPresent);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key,
      STAMP_KEYS.has(key) && field != null ? '<at>' : stampsPresent(field),
    ])
  );
}

const ID_KEY = /^id$|Id$|_id$|Ids$|_ids$/;

export function normalized(outcome: Outcome): string {
  const { createdIds, ...compared } = outcome;
  const created = new Set(createdIds);
  const labels = new Map<string, string>();
  const label = (text: string) => {
    if (!created.has(text)) return text;
    if (!labels.has(text)) labels.set(text, `created#${labels.size + 1}`);
    return labels.get(text) as string;
  };
  return JSON.stringify(createdIdsLabelled(stampsPresent(compared), label, false));
}

function createdIdsLabelled(
  value: unknown,
  label: (text: string) => string,
  idPosition: boolean
): unknown {
  if (typeof value === 'string') return idPosition ? label(value) : value;
  if (Array.isArray(value)) return value.map((item) => createdIdsLabelled(item, label, idPosition));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key,
      createdIdsLabelled(field, label, ID_KEY.test(key)),
    ])
  );
}

function seconds(at: unknown): number {
  return typeof at === 'string' && Number.isNaN(Number(at)) ? Date.parse(at) / 1000 : Number(at);
}

function stampedObjects(value: unknown): { created: number; updated: number }[] {
  if (Array.isArray(value)) return value.flatMap(stampedObjects);
  if (value === null || typeof value !== 'object') return [];
  const record = value as Record<string, unknown>;
  const created = record.createdAt ?? record.created_at;
  const updated = record.updatedAt ?? record.updated_at;
  const own =
    created != null && updated != null
      ? [{ created: seconds(created), updated: seconds(updated) }]
      : [];
  return [...own, ...Object.values(record).flatMap(stampedObjects)];
}

export function stampsOutOfOrder(outcome: Outcome): number {
  return stampedObjects([outcome.body, outcome.tables]).filter(
    ({ created, updated }) => !(updated >= created)
  ).length;
}

interface StampedPolicy {
  id: string;
  updatedAt: string;
  terms: { id: string; updatedAt: string }[];
}

export function editedTermStamps(outcome: Outcome, termId: string) {
  const policy = (outcome.body as { data: StampedPolicy }).data;
  const term = policy.terms.find((t) => t.id === termId);
  const row = (table: string, id: string) =>
    (outcome.tables[table] as { id: string; updated_at: unknown }[]).find((r) => r.id === id);
  return {
    returnedPolicy: seconds(policy.updatedAt),
    returnedTerm: seconds(term?.updatedAt),
    storedPolicy: seconds(row('policies', policy.id)?.updated_at),
    storedTerm: seconds(row('terms', termId)?.updated_at),
  };
}

async function withFixedIdsAndZone<T>(run: () => Promise<T>): Promise<T> {
  const processZone = process.env.TZ;
  fixedIds.on = true;
  fixedIds.issued = [];
  process.env.TZ = PROCESS_ZONE;
  try {
    return await run();
  } finally {
    fixedIds.on = false;
    if (processZone === undefined) delete process.env.TZ;
    else process.env.TZ = processZone;
  }
}

export function outcomeOf(
  setup: Step,
  send: Send,
  modeOrFast: boolean | Mode,
  race?: Step,
  cleanup?: Step,
  raceAtScale = false
): Promise<Outcome & { userId: string }> {
  return withFixedIdsAndZone(() =>
    pinnedOutcomeOf(setup, send, modeOrFast, race, cleanup, raceAtScale)
  );
}

async function pinnedOutcomeOf(
  setup: Step,
  send: Send,
  modeOrFast: boolean | Mode,
  race: Step | undefined,
  cleanup: Step | undefined,
  raceAtScale: boolean
): Promise<Outcome & { userId: string }> {
  photoSerial = 0;
  const mode: Mode =
    typeof modeOrFast === 'string' ? modeOrFast : modeOrFast ? 'fast' : 'transaction';
  const fast = mode === 'fast';
  const h = await newHarness(mode);
  try {
    const slowSetup = spyOn(insuranceOneStatement, 'applies').mockReturnValue(false);
    try {
      await setup(h);
    } finally {
      slowSetup.mockRestore();
    }
    setSystemTime(LATER);
    const seeded = {
      policyId: h.policyId,
      termIds: [...h.termIds],
      claimIds: [...h.claimIds],
    };
    const issuedBeforeSend = fixedIds.issued.length;
    const forced = forcedTransactionPath(mode);
    const storage = spyOn(photoService, 'deleteStoredPhotoObjects').mockResolvedValue();
    const transactionPath = !fast || !insuranceOneStatement.applies();
    const racing = race ? raceBeforeWrite(h, race, fast) : [];
    if (race && transactionPath)
      racing.push(...(await raceOnTransactionPath(h, race, raceAtScale)));
    let response: Response | undefined;
    await traceRequest(() => h.request('GET', '/api/v1/auth/me'), false);
    try {
      const trace = await traceRequest(async () => {
        response = await send(h);
        return response.clone() as Response;
      }, false);
      const files = storage.mock.calls
        .flatMap(([refs]) => refs.map((ref) => ref.storageRef))
        .sort();
      const res = response as Response;
      const body = await res.json();
      return {
        status: res.status,
        body,
        devPolicy: await devPolicyOf(body),
        tables: await tables(h.ctx),
        deletedFiles: files,
        roundTrips: trace.roundTrips,
        seeded,
        createdIds: fixedIds.issued.slice(issuedBeforeSend),
        userId: h.ctx.user.id,
      };
    } finally {
      storage.mockRestore();
      for (const spy of racing) spy.mockRestore();
      for (const spy of forced) spy.mockRestore();
    }
  } finally {
    await cleanup?.(h);
    h.ctx.close();
    setSystemTime();
  }
}

function forcedTransactionPath(mode: Mode): Mock<(...args: never[]) => unknown>[] {
  if (mode === 'fast') return [];
  const applies = spyOn(insuranceOneStatement, 'applies').mockReturnValue(false);
  if (mode === 'dev') return [applies] as Mock<(...args: never[]) => unknown>[];
  return [
    applies,
    spyOn(repos().insuranceClaims, 'createIfCurrency').mockResolvedValue(null),
  ] as Mock<(...args: never[]) => unknown>[];
}

async function devPolicyOf(body: unknown): Promise<unknown> {
  const data = (body as { data?: { id?: unknown; terms?: unknown } }).data;
  if (typeof data?.id !== 'string' || !Array.isArray(data.terms)) return undefined;
  const { policies, scaleOf } = await devReadPolicies({ policyId: data.id });
  const policy = policies[0];
  if (!policy) return null;
  return JSON.parse(JSON.stringify(ownerPolicyToApi(policy as never, scaleOf(policy.userId))));
}

async function raceOnTransactionPath(
  h: Harness,
  race: Step,
  atScale: boolean
): Promise<Mock<(...args: never[]) => unknown>[]> {
  if (!atScale) {
    await race(h);
    return [];
  }
  const preferences = repos().preferences;
  const writeAtScale = preferences.writeAtScale.bind(preferences);
  return [
    spyOn(preferences, 'writeAtScale').mockImplementationOnce(async (...args) => {
      await race(h);
      return writeAtScale(...args);
    }),
  ] as Mock<(...args: never[]) => unknown>[];
}

function raceBeforeWrite(
  h: Harness,
  race: Step,
  fast: boolean
): Mock<(...args: never[]) => unknown>[] {
  if (!fast || !insuranceOneStatement.applies()) return [];
  const { applyPlan, updateClaimInOneStatement } = fastWrites;
  const policies = repos().insurancePolicies;
  const deleteWithChildren = policies.deleteWithChildren.bind(policies);
  return [
    spyOn(policies, 'deleteWithChildren').mockImplementation(async (...args) => {
      await race(h);
      return deleteWithChildren(...args);
    }),
    spyOn(fastWrites, 'applyPlan').mockImplementation(async (...args) => {
      await race(h);
      return applyPlan(...args);
    }),
    spyOn(fastWrites, 'updateClaimInOneStatement').mockImplementation(async (...args) => {
      await race(h);
      return updateClaimInOneStatement(...args);
    }),
  ] as Mock<(...args: never[]) => unknown>[];
}
