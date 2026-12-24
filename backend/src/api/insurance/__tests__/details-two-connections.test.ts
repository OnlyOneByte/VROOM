import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { and, asc, eq } from 'drizzle-orm';
import { type AppContext, createPostgresAppContext, installAppContext } from '../../../app-context';
import {
  type AsyncPgDatabase,
  bunSqlConnection,
  openAsyncPostgres,
} from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb } from '../../../db/handle';
import {
  insuranceCoverages,
  insurancePolicies,
  insurancePolicyDrivers,
  insuranceTerms,
  insuranceTermVehicles,
  userPreferences,
  users,
  vehicles,
} from '../../../db/schema';
import { ConflictError } from '../../../errors';
import { backupService } from '../../sync/backup';
import { restoreService } from '../../sync/restore';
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

type Held = ReturnType<typeof holdOpen>;

async function whileHeld(held: Held, body: () => Promise<void>): Promise<void> {
  try {
    await held.ready;
    await body();
  } finally {
    held.release();
    await held.done;
  }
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
    let firstContext: AppContext;
    let secondContext: AppContext;
    let carCount = 0;

    async function open(): Promise<AsyncPgDatabase> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      return openAsyncPostgres(bunSqlConnection(reserved)).db;
    }

    beforeAll(async () => {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name)).migrate();
      const [firstDb, secondDb] = [await open(), await open()];
      first = firstDb as unknown as AppDb;
      second = secondDb as unknown as AppDb;
      firstContext = createPostgresAppContext(firstDb);
      secondContext = createPostgresAppContext(secondDb);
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

    async function termCars(termId: string): Promise<string[]> {
      const rows = await first
        .select({ vehicleId: insuranceTermVehicles.vehicleId })
        .from(insuranceTermVehicles)
        .where(eq(insuranceTermVehicles.termId, termId))
        .orderBy(asc(insuranceTermVehicles.vehicleId));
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
        const target = await seedTerm([await seedCar()]);
        const held = holdOpen(first, (tx) =>
          replacePolicyDetails(target, { drivers: [{ name: 'Ann' }, { name: 'Bo' }] }, tx)
        );
        let contender: Promise<unknown> = Promise.resolve();
        await whileHeld(held, async () => {
          contender = replacePolicyDetails(target, { drivers: [{ name: 'Cy' }] }, second);
          expect(await stillWaiting(contender), 'the second save waits for the first').toBe(true);
        });
        await contender;
        expect(await driverNames(target.policy.id)).toEqual(['Cy']);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a phone save that waits for a driver save returns the drivers it committed',
      async () => {
        const target = await seedTerm([await seedCar()]);
        const held = holdOpen(first, (tx) =>
          replacePolicyDetails(target, { drivers: [{ name: 'Ann' }] }, tx)
        );
        let contender: ReturnType<typeof replacePolicyDetails> | undefined;
        await whileHeld(held, async () => {
          contender = replacePolicyDetails(target, { roadsidePhone: '1-800-555-0100' }, second);
          expect(await stillWaiting(contender), 'the phone save waits').toBe(true);
        });
        const saved = (await contender)?.policy;
        expect(saved?.drivers.map((d) => d.name)).toEqual(['Ann']);
        expect(saved?.roadsidePhone).toBe('1-800-555-0100');
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a coverage save for a car being deleted waits, then saves nothing',
      async () => {
        const [kept, removed] = [await seedCar(), await seedCar()];
        const target = await seedTerm([kept, removed]);
        const held = holdOpen(first, (tx) => tx.delete(vehicles).where(eq(vehicles.id, removed)));
        let contender: Promise<unknown> = Promise.resolve();
        await whileHeld(held, async () => {
          contender = replaceTermDetails(target, collision(removed), second);
          expect(await stillWaiting(contender), 'the save waits for the car removal').toBe(true);
        });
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
        let contender: Promise<unknown> = Promise.resolve();
        await whileHeld(held, async () => {
          contender = second.delete(vehicles).where(eq(vehicles.id, removed));
          expect(await stillWaiting(contender), 'the removal waits for the save').toBe(true);
        });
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
        let contender: Promise<unknown> = Promise.resolve();
        await whileHeld(held, async () => {
          contender = replaceTermDetails(target, collision(removed), second);
          expect(await stillWaiting(contender), 'the save waits for the term edit').toBe(true);
        });
        await expect(contender).rejects.toBeInstanceOf(ConflictError);
        expect(await coveredCars(target.term.id)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'saving coverage first: taking the car off the term waits, then refuses and keeps the row',
      async () => {
        const [kept, removed] = [await seedCar(), await seedCar()];
        const target = await seedTerm([kept, removed]);
        const held = holdOpen(first, (tx) =>
          replaceTermDetails(target, collision(kept, removed), tx)
        );
        let contender: Promise<unknown> = Promise.resolve();
        await whileHeld(held, async () => {
          contender = new InsurancePolicyRepository(second).updateTerm(
            target.policy.id,
            target.term.id,
            { policyNumber: 'EDITED-1', vehicleCoverage: { vehicleIds: [kept] } },
            userId
          );
          expect(await stillWaiting(contender), 'the term edit waits for the save').toBe(true);
        });
        await expect(contender).rejects.toBeInstanceOf(ConflictError);
        await expect(contender).rejects.toThrow("Remove this car's coverages first");
        expect(await coveredCars(target.term.id)).toEqual([kept, removed]);
        expect(await termCars(target.term.id)).toEqual([kept, removed].sort());
        const [term] = await first
          .select({ policyNumber: insuranceTerms.policyNumber })
          .from(insuranceTerms)
          .where(eq(insuranceTerms.id, target.term.id));
        expect(term?.policyNumber).toBe(null);
      },
      TEST_TIMEOUT_MS
    );

    async function clearedCoverageBackup() {
      const [kept, removed] = [await seedCar(), await seedCar()];
      const target = await seedTerm([kept, removed]);
      await replaceTermDetails(target, collision(removed), first);
      installAppContext(firstContext);
      const zip = await backupService.exportAsZip(userId);
      await first.delete(insuranceCoverages).where(eq(insuranceCoverages.termId, target.term.id));
      return { kept, removed, target, zip };
    }

    async function expectRestorableBackup(): Promise<void> {
      installAppContext(firstContext);
      const parsed = await backupService.parseZipBackup(await backupService.exportAsZip(userId));
      expect(backupService.validateBackupData(parsed).errors).toEqual([]);
    }

    test(
      'a merge restore bringing a car coverage back: taking the car off the term waits, then refuses',
      async () => {
        const { kept, removed, target, zip } = await clearedCoverageBackup();
        const held = holdOpen(first, () => restoreService.restoreFromBackup(userId, zip, 'merge'));
        let contender: Promise<unknown> = Promise.resolve();
        await whileHeld(held, async () => {
          contender = new InsurancePolicyRepository(second).updateTerm(
            target.policy.id,
            target.term.id,
            { vehicleCoverage: { vehicleIds: [kept] } },
            userId
          );
          expect(await stillWaiting(contender), 'the term edit waits for the merge').toBe(true);
        });
        await expect(contender).rejects.toThrow("Remove this car's coverages first");
        expect(await coveredCars(target.term.id)).toEqual([removed]);
        expect(await termCars(target.term.id)).toEqual([kept, removed].sort());
        await expectRestorableBackup();
      },
      TEST_TIMEOUT_MS
    );

    test(
      'taking a car off the term during a merge restore: the merge waits, then leaves its coverage out',
      async () => {
        const { kept, target, zip } = await clearedCoverageBackup();
        const policies = new InsurancePolicyRepository(first);
        const held = holdOpen(first, () =>
          policies.updateTerm(
            target.policy.id,
            target.term.id,
            { vehicleCoverage: { vehicleIds: [kept] } },
            userId
          )
        );
        let merge: Promise<unknown> = Promise.resolve();
        await whileHeld(held, async () => {
          installAppContext(secondContext);
          merge = restoreService.restoreFromBackup(userId, zip, 'merge');
          expect(await stillWaiting(merge), 'the merge waits for the term edit').toBe(true);
        });
        await merge;
        expect(await coveredCars(target.term.id)).toEqual([]);
        expect(await termCars(target.term.id)).toEqual([kept]);
        await expectRestorableBackup();
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a car that joined the term after the load and is being archived refuses the save and keeps the saved coverage',
      async () => {
        const [loadedCar, joined] = [await seedCar(), await seedCar()];
        const target = await seedTerm([loadedCar]);
        await replaceTermDetails(target, collision(loadedCar), first);
        await new InsurancePolicyRepository(first).updateTerm(
          target.policy.id,
          target.term.id,
          { vehicleCoverage: { vehicleIds: [loadedCar, joined] } },
          userId
        );
        expect(await coveredCars(target.term.id)).toEqual([loadedCar]);
        const held = holdOpen(first, (tx) =>
          tx.update(vehicles).set({ archivedAt: new Date() }).where(eq(vehicles.id, joined))
        );
        await whileHeld(held, async () => {
          const save = replaceTermDetails(target, termWide, second);
          await expect(save).rejects.toBeInstanceOf(ConflictError);
          await expect(save).rejects.toThrow('cars on this policy changed');
        });
        expect(await coveredCars(target.term.id)).toEqual([loadedCar]);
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
        let resync: Promise<unknown> = Promise.resolve();
        await whileHeld(held, async () => {
          resync = syncStructuredInsurance(stale, second);
          expect(await stillWaiting(resync), 'the resync waits for the save').toBe(true);
        });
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
