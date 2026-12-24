import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { asc, eq } from 'drizzle-orm';
import { bunSqlConnection, openAsyncPostgres } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb } from '../../../db/handle';
import {
  insuranceCoverages,
  insurancePolicyDrivers,
  userPreferences,
  users,
  vehicles,
} from '../../../db/schema';
import { ConflictError } from '../../../errors';
import type { TermTarget } from '../details-guard';
import { replacePolicyDetails, replaceTermDetails } from '../details-write';
import { InsurancePolicyRepository } from '../repository';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const HOLD_MS = 300;
const TEST_TIMEOUT_MS = 30_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

function holdPoint() {
  let reached: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    reached = resolve;
  });
  return { held, reached };
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'insurance detail saves on two backend connections to a real Postgres server',
  () => {
    const name = `vroom_details_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    const userId = 'details-user';
    let first: AppDb;
    let second: AppDb;
    let carCount = 0;

    async function open(): Promise<AppDb> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      return openAsyncPostgres(bunSqlConnection(reserved)).db as unknown as AppDb;
    }

    beforeAll(async () => {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name)).migrate();
      first = await open();
      second = await open();
      await first
        .insert(users)
        .values({ id: userId, email: 'details@vroom.test', displayName: 'Details' });
      await first.insert(userPreferences).values({ userId, currencyUnit: 'USD' });
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    async function seedCar(): Promise<string> {
      const id = `details-car-${++carCount}`;
      await first
        .insert(vehicles)
        .values({ id, userId, make: 'Lock', model: 'Car', year: 2020, purchasePrice: 3000 });
      return id;
    }

    async function seedTerm(vehicleIds: string[]): Promise<TermTarget> {
      const created = await new InsurancePolicyRepository(first).create(
        {
          company: 'Two Connections Mutual',
          terms: [
            {
              startDate: new Date('2026-01-01'),
              endDate: new Date('2026-07-01'),
              vehicleCoverage: { vehicleIds },
            },
          ],
        },
        userId
      );
      const termId = created.terms[0]?.id as string;
      const term = {
        id: termId,
        vehicles: vehicleIds.map((vehicleId) => ({ termId, vehicleId })),
        coverages: [],
        discounts: [],
      };
      const policy = { id: created.id, userId, terms: [term], drivers: [] };
      return { policy, term, scale: 100, currency: 'USD' } as unknown as TermTarget;
    }

    async function coveredCars(termId: string): Promise<(string | null)[]> {
      const rows = await first
        .select({ vehicleId: insuranceCoverages.vehicleId })
        .from(insuranceCoverages)
        .where(eq(insuranceCoverages.termId, termId));
      return rows.map((row) => row.vehicleId);
    }

    const collision = (vehicleId: string) => ({
      coverages: [{ vehicleId, code: 'collision' as const, deductible: 500 }],
    });

    test(
      'a second driver list waits for the first and replaces it instead of adding to it',
      async () => {
        const { policy } = await seedTerm([await seedCar()]);
        const { held, reached } = holdPoint();
        const firstSave = first.transaction(async (tx) => {
          await replacePolicyDetails(policy, { drivers: [{ name: 'Ann' }, { name: 'Bo' }] }, tx);
          reached();
          await sleep(HOLD_MS);
        });
        await held;
        const started = performance.now();
        await replacePolicyDetails(policy, { drivers: [{ name: 'Cy' }] }, second);
        const waited = performance.now() - started;
        await firstSave;

        expect(waited, 'the second save waited for the first').toBeGreaterThan(HOLD_MS / 2);
        const drivers = await first
          .select({ name: insurancePolicyDrivers.name, position: insurancePolicyDrivers.position })
          .from(insurancePolicyDrivers)
          .where(eq(insurancePolicyDrivers.policyId, policy.id))
          .orderBy(asc(insurancePolicyDrivers.position));
        expect(drivers).toEqual([{ name: 'Cy', position: 0 }]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a coverage save for a car being deleted waits, then saves nothing',
      async () => {
        const [kept, removed] = [await seedCar(), await seedCar()];
        const target = await seedTerm([kept, removed]);
        const { held, reached } = holdPoint();
        const removal = first.transaction(async (tx) => {
          await tx.delete(vehicles).where(eq(vehicles.id, removed));
          reached();
          await sleep(HOLD_MS);
        });
        await held;
        const started = performance.now();
        const save = replaceTermDetails(target, collision(removed), second);
        await expect(save).rejects.toBeInstanceOf(ConflictError);
        const waited = performance.now() - started;
        await removal;

        expect(waited, 'the save waited for the car removal').toBeGreaterThan(HOLD_MS / 2);
        expect(await coveredCars(target.term.id)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a coverage save for a car being taken off the term waits, then saves nothing',
      async () => {
        const [kept, removed] = [await seedCar(), await seedCar()];
        const target = await seedTerm([kept, removed]);
        const policies = new InsurancePolicyRepository(first);
        const { held, reached } = holdPoint();
        const removal = first.transaction(async () => {
          await policies.updateTerm(
            target.policy.id,
            target.term.id,
            { vehicleCoverage: { vehicleIds: [kept] } },
            userId
          );
          reached();
          await sleep(HOLD_MS);
        });
        await held;
        const started = performance.now();
        const save = replaceTermDetails(target, collision(removed), second);
        await expect(save).rejects.toBeInstanceOf(ConflictError);
        const waited = performance.now() - started;
        await removal;

        expect(waited, 'the save waited for the term edit').toBeGreaterThan(HOLD_MS / 2);
        expect(await coveredCars(target.term.id)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a car removal that starts during a coverage save waits and takes the saved row with it',
      async () => {
        const [kept, removed] = [await seedCar(), await seedCar()];
        const target = await seedTerm([kept, removed]);
        const { held, reached } = holdPoint();
        const save = first.transaction(async (tx) => {
          await replaceTermDetails(target, collision(removed), tx);
          reached();
          await sleep(HOLD_MS);
        });
        await held;
        const started = performance.now();
        await second.delete(vehicles).where(eq(vehicles.id, removed));
        const waited = performance.now() - started;
        await save;

        expect(waited, 'the removal waited for the save').toBeGreaterThan(HOLD_MS / 2);
        expect(await coveredCars(target.term.id)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );
  }
);
