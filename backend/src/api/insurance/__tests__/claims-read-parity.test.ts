import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { SETUP_TIMEOUT_MS } from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { claimsWithPolicy } from '../one-statement';
import { CARS, createPolicy, fileClaim, type Harness, newHarness } from './parity-harness';

const [A, B] = CARS as [string, string];

let h: Harness | undefined;

afterEach(() => {
  h?.ctx.close();
  h = undefined;
  setSystemTime();
});

async function seededPolicy(claimDates: string[]): Promise<Harness> {
  const harness = await newHarness();
  await createPolicy(harness, {
    company: 'Claims Mutual',
    terms: [
      {
        startDate: '2024-01-01T00:00:00.000Z',
        endDate: '2025-01-01T00:00:00.000Z',
        totalCost: 500,
        vehicleCoverage: { vehicleIds: [A, B] },
      },
    ],
  });
  for (const [i, claimDate] of claimDates.entries()) {
    await fileClaim(harness, {
      claimDate,
      claimType: 'collision',
      payoutAmount: 100 + i,
      ...(i % 3 === 0 ? {} : { vehicleId: i % 3 === 1 ? A : B }),
    });
  }
  return harness;
}

async function claimsAs(
  harness: Harness,
  reader: Invitee | null,
  withPolicy: boolean
): Promise<{ status: number; body: unknown; roundTrips: number }> {
  const forced = withPolicy ? null : spyOn(claimsWithPolicy, 'applies').mockReturnValue(false);
  try {
    const path = `/api/v1/insurance/${harness.policyId}/claims`;
    const send = () => (reader ? reader.request('GET', path) : harness.request('GET', path));
    let response: Response | undefined;
    const trace = await traceRequest(async () => {
      response = await send();
      return response.clone() as Response;
    });
    const res = response as Response;
    return { status: res.status, body: await res.json(), roundTrips: trace.roundTrips };
  } finally {
    forced?.mockRestore();
  }
}

const DATES = ['2024-02-01', '2024-03-01', '2024-04-01', '2024-05-01', '2024-06-01'];

describe('listing claims with the policy read', () => {
  test(
    'matches the separate reads for the owner in three round trips',
    async () => {
      h = await seededPolicy(DATES);
      const fast = await claimsAs(h, null, true);
      const slow = await claimsAs(h, null, false);
      expect(fast.status).toBe(200);
      expect(fast.body).toEqual(slow.body);
      expect((fast.body as { count: number }).count).toBe(DATES.length);
      expect(fast.roundTrips).toBeLessThanOrEqual(3);
      expect(slow.roundTrips).toBeGreaterThan(3);
    },
    SETUP_TIMEOUT_MS
  );

  test.each(['editor', 'viewer'] as const)(
    'matches the separate reads for a %s of one covered car',
    async (level) => {
      h = await seededPolicy(DATES);
      const member = await createInvitee(h.ctx, `claims-${level}`);
      await shareCar(h.ctx, A, member, level);
      const fast = await claimsAs(h, member, true);
      const slow = await claimsAs(h, member, false);
      expect(fast).toEqual({ ...slow, roundTrips: fast.roundTrips });
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'orders claims on the same date newest filed first',
    async () => {
      h = await seededPolicy([]);
      const day = '2024-03-01';
      const filedAt = ['2025-06-15T10:00:00Z', '2025-06-15T11:00:00Z', '2025-06-15T11:00:00Z'];
      for (const [i, at] of filedAt.entries()) {
        setSystemTime(new Date(at));
        await fileClaim(h, { claimDate: day, claimType: 'other', payoutAmount: i + 1 });
      }
      await fileClaim(h, { claimDate: '2024-04-01', claimType: 'theft' });
      const fast = await claimsAs(h, null, true);
      const ids = (fast.body as { data: { id: string }[] }).data.map((claim) => claim.id);
      const [first, second, third, later] = h.claimIds as [string, string, string, string];
      const sameSecond = [second, third].sort().reverse();
      expect(ids).toEqual([later, ...sameSecond, first]);
    },
    SETUP_TIMEOUT_MS
  );
});
