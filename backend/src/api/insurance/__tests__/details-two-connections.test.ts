import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { and, asc, eq } from 'drizzle-orm';
import { bunSqlConnection, openAsyncPostgres } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb } from '../../../db/handle';
import {
  insuranceCoverages,
  insurancePolicies,
  insurancePolicyDrivers,
  insuranceTerms,
  userPreferences,
  users,
  vehicles,
} from '../../../db/schema';
import { ConflictError } from '../../../errors';
import type { TermTarget } from '../details-guard';
import { replacePolicyDetails, replaceTermDetails } from '../details-write';
import { InsurancePolicyRepository } from '../repository';
import { syncStructuredInsurance } from '../structured-sync';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const STILL_WAITING_MS = 250;
const TEST_TIMEOUT_MS = 30_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

function holdOpen(db: AppDb, work: (tx: AppDb) => Promise<unknown>) {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const done = db.transaction(async (tx) => {
    await work(tx as unknown as AppDb);
    reached();
    await gate;
  });
  return { ready: Promise.race([ready, done]), release, done };
}

async function stillWaiting(contender: Promise<unknown>): Promise<boolean> {
  const settled = contender.then(
    () => false,
    () => false
  );
  return Promise.race([settled, sleep(STILL_WAITING_MS).then(() => true)]);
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

    async function seedTerm(vehicleIds: string[], deductibleAmount?: number): Promise<TermTarget> {
      const created = await new InsurancePolicyRepository(first).create(
        {
          company: 'Two Connections Mutual',
          terms: [
            {
              startDate: new Date('2026-01-01'),
              endDate: new Date('2026-07-01'),
              deductibleAmount,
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
      const policy = { id: created.id, userId, terms: [term], vehicleIds, drivers: [] };
      return { policy, term, scale: 100, currency: 'USD' } as unknown as TermTarget;
    }

    async function coveredCars(termId: string): Promise<(string | null)[]> {
      const rows = await first
        .select({ vehicleId: insuranceCoverages.vehicleId })
        .from(insuranceCoverages)
        .where(eq(insuranceCoverages.termId, termId))
        .orderBy(asc(insuranceCoverages.id));
      return rows.map((row) => row.vehicleId);
    }

    async function driverNames(policyId: string): Promise<string[]> {
      const rows = await first
        .select({ name: insurancePolicyDrivers.name })
        .from(insurancePolicyDrivers)
        .where(eq(insurancePolicyDrivers.policyId, policyId))
        .orderBy(asc(insurancePolicyDrivers.position));
      return rows.map((row) => row.name);
    }

    const collision = (...vehicleIds: string[]) => ({
      coverages: vehicleIds.map((vehicleId) => ({
        vehicleId,
        code: 'collision' as const,
        deductible: 500,
      })),
    });

    const termWide = { coverages: [{ vehicleId: null, code: 'bi' as const, limitPerPerson: 500 }] };

    test(
      'a second driver list waits for the first and replaces it instead of adding to it',
      async () => {
        const { policy } = await seedTerm([await seedCar()]);
        const held = holdOpen(first, (tx) =>
          replacePolicyDetails(policy, { drivers: [{ name: 'Ann' }, { name: 'Bo' }] }, tx)
        );
        await held.ready;
        const contender = replacePolicyDetails(policy, { drivers: [{ name: 'Cy' }] }, second);

        expect(await stillWaiting(contender), 'the second save waits for the first').toBe(true);
        expect(await driverNames(policy.id)).toEqual([]);
        held.release();
        await held.done;
        await contender;
        expect(await driverNames(policy.id)).toEqual(['Cy']);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a phone save that waits for a driver save returns the drivers it committed',
      async () => {
        const { policy } = await seedTerm([await seedCar()]);
        const held = holdOpen(first, (tx) =>
          replacePolicyDetails(policy, { drivers: [{ name: 'Ann' }] }, tx)
        );
        await held.ready;
        const contender = replacePolicyDetails(policy, { roadsidePhone: '1-800-555-0100' }, second);

        expect(await stillWaiting(contender), 'the phone save waits').toBe(true);
        held.release();
        await held.done;
        const saved = await contender;
        expect(saved.drivers.map((d) => d.name)).toEqual(['Ann']);
        expect(saved.roadsidePhone).toBe('1-800-555-0100');
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a coverage save for a car being deleted waits, then saves nothing',
      async () => {
        const [kept, removed] = [await seedCar(), await seedCar()];
        const target = await seedTerm([kept, removed]);
        const held = holdOpen(first, (tx) => tx.delete(vehicles).where(eq(vehicles.id, removed)));
        await held.ready;
        const contender = replaceTermDetails(target, collision(removed), second);

        expect(await stillWaiting(contender), 'the save waits for the car removal').toBe(true);
        held.release();
        await held.done;
        await expect(contender).rejects.toBeInstanceOf(ConflictError);
        expect(await coveredCars(target.term.id)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a car removal that starts during a coverage save waits and takes the saved row with it',
      async () => {
        const [kept, removed] = [await seedCar(), await seedCar()];
        const target = await seedTerm([kept, removed]);
        const held = holdOpen(first, (tx) => replaceTermDetails(target, collision(removed), tx));
        await held.ready;
        const contender = second.delete(vehicles).where(eq(vehicles.id, removed));

        expect(await stillWaiting(contender), 'the removal waits for the save').toBe(true);
        held.release();
        await held.done;
        await contender;
        expect(await coveredCars(target.term.id)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'taking a car off the term first: the coverage save waits, then refuses and saves nothing',
      async () => {
        const [kept, removed] = [await seedCar(), await seedCar()];
        const target = await seedTerm([kept, removed]);
        const policies = new InsurancePolicyRepository(first);
        const held = holdOpen(first, () =>
          policies.updateTerm(
            target.policy.id,
            target.term.id,
            { vehicleCoverage: { vehicleIds: [kept] } },
            userId
          )
        );
        await held.ready;
        const contender = replaceTermDetails(target, collision(removed), second);

        expect(await stillWaiting(contender), 'the save waits for the term edit').toBe(true);
        held.release();
        await held.done;
        await expect(contender).rejects.toBeInstanceOf(ConflictError);
        expect(await coveredCars(target.term.id)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'saving coverage first: taking the car off the term waits, then drops that car’s row',
      async () => {
        const [kept, removed] = [await seedCar(), await seedCar()];
        const target = await seedTerm([kept, removed]);
        const held = holdOpen(first, (tx) =>
          replaceTermDetails(target, collision(kept, removed), tx)
        );
        await held.ready;
        const contender = new InsurancePolicyRepository(second).updateTerm(
          target.policy.id,
          target.term.id,
          { vehicleCoverage: { vehicleIds: [kept] } },
          userId
        );

        expect(await stillWaiting(contender), 'the term edit waits for the save').toBe(true);
        held.release();
        await held.done;
        await contender;
        expect(await coveredCars(target.term.id)).toEqual([kept]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a car that joined the term after the load and is being archived refuses the save',
      async () => {
        const [loadedCar, joined] = [await seedCar(), await seedCar()];
        const target = await seedTerm([loadedCar]);
        await new InsurancePolicyRepository(first).updateTerm(
          target.policy.id,
          target.term.id,
          { vehicleCoverage: { vehicleIds: [loadedCar, joined] } },
          userId
        );
        const held = holdOpen(first, (tx) =>
          tx.update(vehicles).set({ archivedAt: new Date() }).where(eq(vehicles.id, joined))
        );
        await held.ready;
        const save = replaceTermDetails(target, termWide, second);

        await expect(save).rejects.toBeInstanceOf(ConflictError);
        await expect(save).rejects.toThrow('cars on this policy changed');
        held.release();
        await held.done;
        expect(await coveredCars(target.term.id)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a resync from before a coverage save waits for it and does not bring the old row back',
      async () => {
        const target = await seedTerm([await seedCar()], 50000);
        const termId = target.term.id;
        const snapshot = async () => {
          const [policy] = await first
            .select()
            .from(insurancePolicies)
            .where(eq(insurancePolicies.id, target.policy.id));
          const terms = await first
            .select()
            .from(insuranceTerms)
            .where(eq(insuranceTerms.id, termId));
          return { ...(policy as typeof insurancePolicies.$inferSelect), terms };
        };
        await syncStructuredInsurance(await snapshot(), first);
        await first
          .delete(insuranceCoverages)
          .where(
            and(eq(insuranceCoverages.termId, termId), eq(insuranceCoverages.fromBefore, true))
          );
        const stale = await snapshot();
        expect(stale.terms[0]?.deductibleAmount).toBe(50000);

        const held = holdOpen(first, (tx) => replaceTermDetails(target, termWide, tx));
        await held.ready;
        const resync = syncStructuredInsurance(stale, second);

        expect(await stillWaiting(resync), 'the resync waits for the save').toBe(true);
        held.release();
        await held.done;
        await resync;
        const fromBefore = await first
          .select({ id: insuranceCoverages.id })
          .from(insuranceCoverages)
          .where(
            and(eq(insuranceCoverages.termId, termId), eq(insuranceCoverages.fromBefore, true))
          );
        expect(fromBefore).toEqual([]);
        expect(await coveredCars(termId)).toEqual([null]);
      },
      TEST_TIMEOUT_MS
    );
  }
);
