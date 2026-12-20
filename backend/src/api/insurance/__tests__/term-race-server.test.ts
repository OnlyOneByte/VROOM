import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { ValidationError } from '../../../errors';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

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

    async function policy(vehicleId: string): Promise<string> {
      const res = await owner('POST', '/api/v1/insurance', {
        company: 'Race Mutual',
        terms: [
          {
            startDate: '2024-01-01',
            endDate: '2025-01-01',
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
  }
);
