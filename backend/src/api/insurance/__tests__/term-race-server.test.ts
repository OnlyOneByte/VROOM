import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { rawAll } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { ConflictError, ValidationError } from '../../../errors';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { insuranceOneStatement } from '../one-statement';

const TIMEOUT_MS = 30_000;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'insurance term changes that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    let round = 0;

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn('term-owner');
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    async function car(): Promise<string> {
      round++;
      const res = await owner('POST', '/api/v1/vehicles', {
        make: 'Term',
        model: `Car ${round}`,
        year: 2021,
      });
      return ((await res.json()) as { data: { id: string } }).data.id;
    }

    async function policy(vehicleId: string, totalCost?: number): Promise<string> {
      const res = await owner('POST', '/api/v1/insurance', {
        company: 'Race Mutual',
        terms: [
          {
            startDate: '2024-01-01',
            endDate: '2025-01-01',
            totalCost,
            vehicleCoverage: { vehicleIds: [vehicleId] },
          },
        ],
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { data: { id: string } }).data.id;
    }

    const addTerm = (policyId: string, vehicleId: string) =>
      owner('POST', `/api/v1/insurance/${policyId}/terms`, {
        startDate: '2025-01-01T00:00:00.000Z',
        endDate: '2026-01-01T00:00:00.000Z',
        vehicleCoverage: { vehicleIds: [vehicleId] },
      }).then((r) => r.status);

    test(
      'two overlapping terms for one car at once: one is added, the other refused',
      async () => {
        const vehicleId = await car();
        const policyId = await policy(vehicleId);
        const statuses = await server.raceOn('insurance_policies', policyId, [
          () => addTerm(policyId, vehicleId),
          () => addTerm(policyId, vehicleId),
        ]);
        expect([...statuses].sort()).toEqual([201, 400]);
        const terms = await server.query('select 1 from insurance_terms where policy_id = ?', [
          policyId,
        ]);
        expect(terms).toHaveLength(2);
      },
      TIMEOUT_MS
    );

    test(
      'a term added while its car is archived is refused',
      async () => {
        const vehicleId = await car();
        const policyId = await policy(vehicleId);
        const [archived, added] = await server.raceOn(
          'vehicles',
          vehicleId,
          [
            () => owner('PUT', `/api/v1/vehicles/${vehicleId}/archive`, {}).then((r) => r.status),
            () =>
              repos()
                .insurancePolicies.addTerm(
                  policyId,
                  {
                    startDate: new Date('2025-01-01T00:00:00.000Z'),
                    endDate: new Date('2026-01-01T00:00:00.000Z'),
                    vehicleCoverage: { vehicleIds: [vehicleId] },
                  },
                  'term-owner'
                )
                .then(
                  () => 201,
                  (error: unknown) => (error instanceof ValidationError ? 400 : 500)
                ),
          ],
          100
        );
        expect(archived).toBe(200);
        expect(added).toBe(400);
      },
      TIMEOUT_MS
    );

    test(
      'a date edit and an added term on the same car both land',
      async () => {
        const vehicleId = await car();
        const policyId = await policy(vehicleId);
        const [term] = await server.query<{ id: string }>(
          'select id from insurance_terms where policy_id = ?',
          [policyId]
        );
        const settle = (work: Promise<unknown>) =>
          work.then(
            () => 'saved',
            (error: unknown) => String(error)
          );
        const outcomes = await server.whileHolding(
          'select 1 from vehicles where id = ? for update',
          [vehicleId],
          [
            () =>
              settle(
                repos().insurancePolicies.addTerm(
                  policyId,
                  {
                    startDate: new Date('2026-01-01T00:00:00.000Z'),
                    endDate: new Date('2027-01-01T00:00:00.000Z'),
                    vehicleCoverage: { vehicleIds: [vehicleId] },
                  },
                  'term-owner'
                )
              ),
            () =>
              settle(
                repos().insurancePolicies.updateTerm(
                  policyId,
                  term?.id ?? '',
                  { endDate: new Date('2025-02-01T00:00:00.000Z') },
                  'term-owner'
                )
              ),
          ],
          150
        );
        expect(outcomes).toEqual(['saved', 'saved']);
      },
      TIMEOUT_MS
    );

    test(
      'a date edit and an added term on two cars stored out of id order both land',
      async () => {
        const [low, high] = [`a-car-${round}`, `z-car-${round}`];
        round++;
        for (const id of [high, low]) {
          await server.query(
            "insert into vehicles (id, user_id, make, model, year) values (?, 'term-owner', 'Term', 'Pair', 2021)",
            [id]
          );
        }
        const res = await owner('POST', '/api/v1/insurance', {
          company: 'Pair Mutual',
          terms: [
            {
              startDate: '2024-01-01',
              endDate: '2025-01-01',
              vehicleCoverage: { vehicleIds: [high, low] },
            },
          ],
        });
        expect(res.status).toBe(201);
        const policyId = ((await res.json()) as { data: { id: string } }).data.id;
        const [term] = await server.query<{ id: string }>(
          'select id from insurance_terms where policy_id = ?',
          [policyId]
        );
        const settle = (work: Promise<unknown>) =>
          work.then(
            () => 'saved',
            (error: unknown) => String(error)
          );
        const outcomes = await server.whileHolding(
          'select 1 from vehicles where id = ? for update',
          [low],
          [
            () =>
              settle(
                repos().insurancePolicies.addTerm(
                  policyId,
                  {
                    startDate: new Date('2026-01-01T00:00:00.000Z'),
                    endDate: new Date('2027-01-01T00:00:00.000Z'),
                    vehicleCoverage: { vehicleIds: [high, low] },
                  },
                  'term-owner'
                )
              ),
            () =>
              settle(
                repos().insurancePolicies.updateTerm(
                  policyId,
                  term?.id ?? '',
                  { endDate: new Date('2025-02-01T00:00:00.000Z') },
                  'term-owner'
                )
              ),
          ],
          150
        );
        expect(outcomes).toEqual(['saved', 'saved']);
      },
      TIMEOUT_MS
    );

    test(
      'a date edit that waited out a coverage change is refused, and the added term lands',
      async () => {
        const first = await car();
        const second = await car();
        const policyId = await policy(first);
        const [term] = await server.query<{ id: string }>(
          'select id from insurance_terms where policy_id = ?',
          [policyId]
        );
        const termId = term?.id ?? '';
        const settle = (work: Promise<unknown>) =>
          work.then(
            () => 'saved',
            (error: unknown) => (error instanceof ConflictError ? 'conflict' : String(error))
          );
        const outcomes = await server.whileHolding(
          `with car as (select 1 from vehicles where id = ? for no key update),
            held as (select 1 from insurance_policies where id = ? for no key update),
            dropped as (delete from insurance_term_vehicles where term_id = ? returning 1)
          insert into insurance_term_vehicles (term_id, vehicle_id)
            select ?, ? from (select count(*) from car) c, (select count(*) from held) h,
              (select count(*) from dropped) d`,
          [second, policyId, termId, termId, second],
          [
            () =>
              settle(
                repos().insurancePolicies.updateTerm(
                  policyId,
                  termId,
                  { endDate: new Date('2025-02-01T00:00:00.000Z') },
                  'term-owner'
                )
              ),
            () =>
              settle(
                repos().insurancePolicies.addTerm(
                  policyId,
                  {
                    startDate: new Date('2026-01-01T00:00:00.000Z'),
                    endDate: new Date('2027-01-01T00:00:00.000Z'),
                    vehicleCoverage: { vehicleIds: [second] },
                  },
                  'term-owner'
                )
              ),
          ],
          150
        );
        expect(outcomes).toEqual(['conflict', 'saved']);
      },
      TIMEOUT_MS
    );

    test(
      'a term edit and a delete of that term at once both land',
      async () => {
        const vehicleId = await car();
        const policyId = await policy(vehicleId);
        const [term] = await server.query<{ id: string }>(
          'select id from insurance_terms where policy_id = ?',
          [policyId]
        );
        const termId = term?.id ?? '';
        const settle = (work: Promise<unknown>) =>
          work.then(
            () => 'saved',
            (error: unknown) => String(error)
          );
        const outcomes = await server.raceOn(
          'insurance_policies',
          [policyId],
          [
            () =>
              settle(
                repos().insurancePolicies.updateTerm(
                  policyId,
                  termId,
                  { endDate: new Date('2024-12-01T00:00:00.000Z') },
                  'term-owner'
                )
              ),
            () => settle(repos().insurancePolicies.deleteTerm(policyId, termId, 'term-owner')),
          ],
          150
        );
        expect(outcomes).toEqual(['saved', 'saved']);
      },
      TIMEOUT_MS
    );

    const orphanPremiums = () =>
      server.query(
        "select id from expenses where user_id = 'term-owner' and source_type = 'insurance_term' and source_id not in (select id from insurance_terms)"
      );

    test(
      'two terms for different cars on a policy one short of the term cap: one is added, the other refused',
      async () => {
        const policyId = await policy(await car());
        await server.query(
          "insert into insurance_terms (id, policy_id, start_date, end_date) select 'filler-' || g || '-' || ?, ?, g * 1000, g * 1000 + 500 from generate_series(1, 48) g",
          [policyId, policyId]
        );
        const [left, right] = [await car(), await car()];
        const statuses = await server.raceOn(
          'insurance_policies',
          policyId,
          [() => addTerm(policyId, left), () => addTerm(policyId, right)],
          0,
          2
        );
        expect([...statuses].sort()).toEqual([201, 400]);
        const terms = await server.query('select 1 from insurance_terms where policy_id = ?', [
          policyId,
        ]);
        expect(terms).toHaveLength(50);
      },
      TIMEOUT_MS
    );

    test(
      'a policy delete that waits on an added term also removes the premium of that term',
      async () => {
        const policyId = await policy(await car());
        const added = await car();
        const outcomes = await server.whileHolding(
          'select 1 from insurance_policies where id = ? for no key update',
          [policyId],
          [
            () =>
              owner('POST', `/api/v1/insurance/${policyId}/terms`, {
                startDate: '2025-01-01T00:00:00.000Z',
                endDate: '2026-01-01T00:00:00.000Z',
                totalCost: 600,
                vehicleCoverage: { vehicleIds: [added] },
              }).then((r) => r.status),
            () => owner('DELETE', `/api/v1/insurance/${policyId}`).then((r) => r.status),
          ],
          150,
          2
        );
        expect(outcomes).toEqual([201, 200]);
        expect(await orphanPremiums()).toEqual([]);
      },
      TIMEOUT_MS
    );

    test(
      'a coverage edit that waits on a price edit rebuilds the premium from the saved price',
      async () => {
        const [first, second] = [await car(), await car()];
        const created = await owner('POST', '/api/v1/insurance', {
          company: 'Premium Mutual',
          terms: [
            {
              startDate: '2024-01-01T00:00:00.000Z',
              endDate: '2025-01-01T00:00:00.000Z',
              totalCost: 100,
              vehicleCoverage: { vehicleIds: [first] },
            },
          ],
        });
        expect(created.status).toBe(201);
        const body = (await created.json()) as {
          data: { id: string; terms: { id: string }[] };
        };
        const policyId = body.data.id;
        const termId = body.data.terms[0]?.id ?? '';
        const path = `/api/v1/insurance/${policyId}/terms/${termId}`;
        const statuses = await server.whileHolding(
          'select 1 from insurance_policies where id = ? for no key update',
          [policyId],
          [
            () => owner('PUT', path, { totalCost: 200 }).then((r) => r.status),
            () =>
              owner('PUT', path, { vehicleCoverage: { vehicleIds: [first, second] } }).then(
                (r) => r.status
              ),
          ],
          150,
          2
        );
        expect(statuses).toEqual([200, 200]);
        const [premium] = await server.query<{ total: number }>(
          "select coalesce(sum(expense_amount), 0)::int as total from expenses where source_type = 'insurance_term' and source_id = ?",
          [termId]
        );
        expect(premium?.total).toBe(20_000);
      },
      TIMEOUT_MS
    );

    const handOverLock = 'select 1 from vehicles where id = ? for no key update';

    test(
      "a policy delete waits for a hand-over's car lock",
      async () => {
        const vehicleId = await car();
        const policyId = await policy(vehicleId);
        const before = await server.deadlocks();
        const statuses = await server.whileHolding(
          handOverLock,
          [vehicleId],
          [() => owner('DELETE', `/api/v1/insurance/${policyId}`).then((r) => r.status)]
        );
        expect(statuses).toEqual([200]);
        expect(
          await server.query('select 1 from insurance_policies where id = ?', [policyId])
        ).toEqual([]);
        expect(await server.deadlocks()).toBe(before);
      },
      TIMEOUT_MS
    );

    test(
      "a term delete waits for a hand-over's car lock",
      async () => {
        const vehicleId = await car();
        const policyId = await policy(vehicleId);
        expect(await addTerm(policyId, vehicleId)).toBe(201);
        const [first] = await server.query<{ id: string }>(
          'select id from insurance_terms where policy_id = ? order by start_date',
          [policyId]
        );
        const termId = first?.id ?? '';
        const before = await server.deadlocks();
        const statuses = await server.whileHolding(
          handOverLock,
          [vehicleId],
          [
            () =>
              owner('DELETE', `/api/v1/insurance/${policyId}/terms/${termId}`).then(
                (r) => r.status
              ),
          ]
        );
        expect(statuses).toEqual([200]);
        expect(await server.query('select 1 from insurance_terms where id = ?', [termId])).toEqual(
          []
        );
        expect(await server.deadlocks()).toBe(before);
      },
      TIMEOUT_MS
    );

    test(
      "a policy delete that meets a term added for a new car waits for that car's hand-over",
      async () => {
        const policyId = await policy(await car());
        const added = await car();
        const policies = repos().insurancePolicies;
        const deleteWithChildren = policies.deleteWithChildren.bind(policies);
        const reached = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const paused = spyOn(policies, 'deleteWithChildren').mockImplementationOnce(
          async (...args) => {
            reached.resolve();
            await resume.promise;
            return deleteWithChildren(...args);
          }
        );
        try {
          const before = await server.deadlocks();
          const deleting = owner('DELETE', `/api/v1/insurance/${policyId}`).then((r) => r.status);
          await reached.promise;
          expect(await addTerm(policyId, added)).toBe(201);
          const statuses = await server.whileHolding(
            handOverLock,
            [added],
            [
              () => {
                resume.resolve();
                return deleting;
              },
            ]
          );
          expect(statuses).toEqual([200]);
          expect(
            await server.query('select 1 from insurance_term_vehicles where vehicle_id = ?', [
              added,
            ])
          ).toEqual([]);
          expect(await server.deadlocks()).toBe(before);
        } finally {
          resume.resolve();
          paused.mockRestore();
        }
      },
      TIMEOUT_MS
    );

    const deleteTargets = async (policyId: string) => ({
      terms: await server.query('select id from insurance_terms where policy_id = ? order by id', [
        policyId,
      ]),
      cars: await server.query(
        'select term_id, vehicle_id from insurance_term_vehicles where term_id in (select id from insurance_terms where policy_id = ?) order by term_id, vehicle_id',
        [policyId]
      ),
      premiums: await server.query(
        "select id from expenses where source_type = 'insurance_term' and source_id in (select id from insurance_terms where policy_id = ?) order by id",
        [policyId]
      ),
    });

    const fallbacks = [
      ['a policy delete', (policyId: string) => `/api/v1/insurance/${policyId}`],
      [
        'a term delete',
        (policyId: string, termId: string) => `/api/v1/insurance/${policyId}/terms/${termId}`,
      ],
    ] as const;

    const queueBehind = (vehicleId: string) =>
      rawAll(
        appContext().asyncDb,
        sql`select 1 from vehicles where id = ${vehicleId} for no key update`
      ).then(() => 0);

    function pauseAfterTheCarRead() {
      const policies = repos().insurancePolicies;
      const findById = policies.findById.bind(policies);
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const spy = spyOn(policies, 'findById').mockImplementationOnce(async (...args) => {
        const read = await findById(...args);
        reached.resolve();
        await resume.promise;
        return read;
      });
      return {
        reached: reached.promise,
        resume: () => resume.resolve(),
        restore: () => {
          resume.resolve();
          spy.mockRestore();
        },
      };
    }

    for (const [name, path] of fallbacks) {
      test(
        `${name} on the transaction path refuses a car covered while it waited for the car lock`,
        async () => {
          const vehicleId = await car();
          const waitedOn = await car();
          const joined = await car();
          const policyId = await policy(vehicleId, 600);
          const [term] = await server.query<{ id: string }>(
            'select id from insurance_terms where policy_id = ?',
            [policyId]
          );
          const termId = term?.id ?? '';
          expect(await addTerm(policyId, waitedOn)).toBe(201);
          const before = await deleteTargets(policyId);
          expect(before.premiums).not.toEqual([]);
          const fallback = spyOn(insuranceOneStatement, 'applies').mockReturnValue(false);
          const pause = pauseAfterTheCarRead();
          try {
            const deleting = owner('DELETE', path(policyId, termId)).then(async (res) => ({
              status: res.status,
              message: ((await res.json()) as { error?: { message: string } }).error?.message ?? '',
            }));
            await pause.reached;
            const [refused] = await server.whileHolding(
              handOverLock,
              [waitedOn],
              [
                () => {
                  pause.resume();
                  return deleting;
                },
                async () => {
                  await server.untilBlocked(1);
                  await server.query(
                    'insert into insurance_term_vehicles (term_id, vehicle_id) values (?, ?)',
                    [termId, joined]
                  );
                  return { status: await queueBehind(waitedOn), message: '' };
                },
              ],
              0,
              2
            );
            expect(refused).toEqual({
              status: 409,
              message:
                'The cars on this policy changed while this was being saved. Reload and try again',
            });
            expect(
              await server.query('select 1 from insurance_policies where id = ?', [policyId])
            ).toHaveLength(1);
            const after = await deleteTargets(policyId);
            expect(after.terms).toEqual(before.terms);
            expect(after.premiums).toEqual(before.premiums);
            expect(after.cars).toHaveLength(before.cars.length + 1);
            expect(after.cars).toEqual(
              expect.arrayContaining([...before.cars, { term_id: termId, vehicle_id: joined }])
            );
          } finally {
            pause.restore();
            fallback.mockRestore();
          }
        },
        TIMEOUT_MS
      );
    }
  }
);
