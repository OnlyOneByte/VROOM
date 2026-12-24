import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import * as rowLocks from '../../../db/row-locks';
import { ON_POSTGRES, SETUP_TIMEOUT_MS } from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import * as photoService from '../../photos/photo-service';
import { insuranceOneStatement } from '../one-statement';
import { CARS, createPolicy, type Harness, LATER, newHarness, ZONE } from './parity-harness';

const [A] = CARS as [string];
const YEAR_2100 = 4_102_444_800;
const AFTER_LOCK = new Date(LATER.getTime() + 3_600_000);
const seconds = (at: Date) => Math.floor(at.getTime() / 1000);

let h: Harness | undefined;
const restores: (() => void)[] = [];

afterEach(() => {
  for (const restore of restores.splice(0)) restore();
  h?.ctx.close();
  h = undefined;
  setSystemTime();
});

const term = (start: string, end: string, totalCost: number) => ({
  startDate: `${start}T00:00:00.000Z`,
  endDate: `${end}T00:00:00.000Z`,
  totalCost,
  vehicleCoverage: { vehicleIds: [A] },
});

function usePath(fast: boolean) {
  if (fast) return;
  const forced = spyOn(insuranceOneStatement, 'applies').mockReturnValue(false);
  restores.push(() => forced.mockRestore());
}

async function seeded(): Promise<Harness> {
  h = await newHarness();
  await createPolicy(h, {
    company: 'Stamp Mutual',
    timeZone: ZONE,
    terms: [term('2024-01-01', '2025-01-01', 1000), term('2025-01-01', '2026-01-01', 1100)],
  });
  setSystemTime(LATER);
  return h;
}

async function stampRows(harness: Harness, update: { policy?: number; terms?: number[] }) {
  if (update.policy !== undefined) {
    await harness.ctx.sql.run('UPDATE insurance_policies SET updated_at = ? WHERE id = ?', [
      update.policy,
      harness.policyId,
    ]);
  }
  for (const [index, at] of (update.terms ?? []).entries()) {
    await harness.ctx.sql.run('UPDATE insurance_terms SET updated_at = ? WHERE id = ?', [
      at,
      harness.termIds[index],
    ]);
  }
}

async function storedStamp(harness: Harness, table: string, id: string): Promise<number> {
  const [row] = (await harness.ctx.sql.all(`SELECT updated_at FROM ${table} WHERE id = ?`, [
    id,
  ])) as { updated_at: unknown }[];
  return Number(row?.updated_at);
}

interface StampedPolicy {
  updatedAt: string;
  terms: { id: string; updatedAt: string }[];
}

const isoSeconds = (at: string | undefined) => Math.floor(Date.parse(at ?? '') / 1000);

async function editStamps(harness: Harness, res: Response, termIndex: number) {
  const body = (await res.json()) as { data: StampedPolicy };
  expect(res.status, JSON.stringify(body)).toBe(200);
  const termId = harness.termIds[termIndex] as string;
  return {
    returnedPolicy: isoSeconds(body.data.updatedAt),
    returnedTerm: isoSeconds(body.data.terms.find((t) => t.id === termId)?.updatedAt),
    storedPolicy: await storedStamp(harness, 'insurance_policies', harness.policyId),
    storedTerm: await storedStamp(harness, 'insurance_terms', termId),
  };
}

function expectOneStamp(stamps: Record<string, number>): number {
  expect(new Set(Object.values(stamps)).size, JSON.stringify(stamps)).toBe(1);
  return stamps.storedTerm as number;
}

const editTerm = (harness: Harness, index: number, body: unknown) =>
  harness.request(
    'PUT',
    `/api/v1/insurance/${harness.policyId}/terms/${harness.termIds[index]}`,
    body
  );

const PRIOR_STAMPS: [string, { policy: number; term: number }][] = [
  [
    'the policy was stamped later than the term',
    { policy: YEAR_2100 + 200, term: YEAR_2100 + 100 },
  ],
  [
    'the term was stamped later than the policy',
    { policy: YEAR_2100 + 100, term: YEAR_2100 + 200 },
  ],
];

const PATHS: [string, boolean][] = [
  ['one statement', true],
  ['transaction path', false],
];

describe('a term edit stamps the term and the policy once', () => {
  for (const [path, fast] of PATHS) {
    for (const [name, prior] of PRIOR_STAMPS) {
      test(
        `the stamp is not older than either row's previous stamp when ${name} (${path})`,
        async () => {
          const harness = await seeded();
          await stampRows(harness, { policy: prior.policy, terms: [prior.term] });
          usePath(fast);
          const stamp = expectOneStamp(
            await editStamps(harness, await editTerm(harness, 0, { totalCost: 1500 }), 0)
          );
          expect(stamp).toBeGreaterThanOrEqual(prior.policy);
          expect(stamp).toBeGreaterThanOrEqual(prior.term);
        },
        SETUP_TIMEOUT_MS
      );
    }

    test(
      `a repriced term returns the stamp it wrote while a later edit of another term lands before the response (${path})`,
      async () => {
        const harness = await seeded();
        await stampRows(harness, { terms: [seconds(LATER), YEAR_2100] });
        usePath(fast);
        const deleteFiles = photoService.deleteStoredPhotoObjects;
        let paused: (() => void) | undefined;
        const reached = Promise.withResolvers<void>();
        const spy = spyOn(photoService, 'deleteStoredPhotoObjects').mockImplementation(
          async (...args) => {
            if (!paused) {
              const resume = Promise.withResolvers<void>();
              paused = resume.resolve;
              reached.resolve();
              await resume.promise;
            }
            return deleteFiles(...args);
          }
        );
        restores.push(() => {
          paused?.();
          spy.mockRestore();
        });
        const repriced = editTerm(harness, 0, { totalCost: 1500 });
        await reached.promise;
        const firstStamp = await storedStamp(harness, 'insurance_terms', harness.termIds[0] ?? '');
        const other = await editTerm(harness, 1, { agentPhone: '555-0100' });
        expect(other.status).toBe(200);
        const laterPolicyStamp = await storedStamp(harness, 'insurance_policies', harness.policyId);
        expect(laterPolicyStamp).toBeGreaterThanOrEqual(YEAR_2100);
        paused?.();
        const res = await repriced;
        const body = (await res.json()) as { data: StampedPolicy };
        expect(res.status, JSON.stringify(body)).toBe(200);
        const returnedTerm = body.data.terms.find((t) => t.id === harness.termIds[0]);
        expect(isoSeconds(body.data.updatedAt)).toBe(firstStamp);
        expect(isoSeconds(returnedTerm?.updatedAt)).toBe(firstStamp);
        expect(firstStamp).toBeLessThan(laterPolicyStamp);
      },
      SETUP_TIMEOUT_MS
    );
  }

  test(
    'the transaction path samples its clock after it holds the locks',
    async () => {
      const harness = await seeded();
      usePath(false);
      const lockAll = rowLocks.lockAll;
      const spy = spyOn(rowLocks, 'lockAll').mockImplementation(async (...args) => {
        await lockAll(...args);
        setSystemTime(AFTER_LOCK);
      });
      restores.push(() => spy.mockRestore());
      const res = await editTerm(harness, 0, { totalCost: 1500 });
      expect(spy).toHaveBeenCalled();
      const stamp = expectOneStamp(await editStamps(harness, res, 0));
      expect(stamp).toBe(seconds(AFTER_LOCK));
    },
    SETUP_TIMEOUT_MS
  );

  test.skipIf(!ON_POSTGRES)(
    'one statement computes its stamp on the server in the write that follows the lock',
    async () => {
      const harness = await seeded();
      let res: Response | undefined;
      const trace = await traceRequest(async () => {
        res = await editTerm(harness, 0, { totalCost: 1500 });
        return res.clone() as Response;
      }, false);
      const lock = trace.sql.findIndex((text) => text.startsWith('with "locked_0"'));
      const stamped = trace.sql.findIndex((text) => text.includes('clock_timestamp()'));
      expect(lock).toBeGreaterThan(-1);
      expect(stamped).toBeGreaterThan(lock);
      const write = trace.sql[stamped] as string;
      expect(write.match(/"updated_at" = \(select at from stamp\)/g)).toHaveLength(2);
      expect(write).toMatch(
        /update "insurance_terms" set [^)]*"updated_at" = \(select at from stamp\)/
      );
      expect(write).toMatch(
        /update "insurance_policies" set "updated_at" = \(select at from stamp\)/
      );
      for (const before of trace.sql.slice(0, lock))
        expect(before).not.toMatch(/clock_timestamp|now\(\)/);
      expectOneStamp(await editStamps(harness, res as Response, 0));
    },
    SETUP_TIMEOUT_MS
  );
});
