import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { SETUP_TIMEOUT_MS } from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { overrideOn, shareCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { CARS, createPolicy, fileClaim, type Harness, newHarness } from './parity-harness';
import { devClaimsList } from './reference/dev-claims-list';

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
  reader: Invitee | null
): Promise<{ status: number; body: unknown; roundTrips: number }> {
  const path = `/api/v1/insurance/${harness.policyId}/claims`;
  const send = () => (reader ? reader.request('GET', path) : harness.request('GET', path));
  let response: Response | undefined;
  const trace = await traceRequest(async () => {
    response = await send();
    return response.clone() as Response;
  });
  const res = response as Response;
  return { status: res.status, body: await res.json(), roundTrips: trace.roundTrips };
}

async function devBody(harness: Harness, reader: Invitee | null): Promise<unknown> {
  const body = await devClaimsList(harness.policyId, reader?.id ?? harness.ctx.user.id);
  return JSON.parse(JSON.stringify(body));
}

async function renameClaim(harness: Harness, from: string, to: string): Promise<void> {
  await harness.ctx.sql.run('UPDATE insurance_claims SET id = ? WHERE id = ?', [to, from]);
}

const DATES = ['2024-02-01', '2024-03-01', '2024-04-01', '2024-05-01', '2024-06-01'];

describe('listing claims with the policy read', () => {
  test(
    'matches the separate reads for the owner in three round trips',
    async () => {
      h = await seededPolicy(DATES);
      const fast = await claimsAs(h, null);
      expect(fast.status).toBe(200);
      expect(fast.body).toEqual(await devBody(h, null));
      expect((fast.body as { count: number }).count).toBe(DATES.length);
      expect(fast.roundTrips).toBeLessThanOrEqual(3);
    },
    SETUP_TIMEOUT_MS
  );

  test.each(['editor', 'viewer'] as const)(
    'matches the separate reads for a %s of one covered car in three round trips',
    async (level) => {
      h = await seededPolicy(DATES);
      const member = await createInvitee(h.ctx, `claims-${level}`);
      await shareCar(h.ctx, A, member, level);
      const fast = await claimsAs(h, member);
      expect(fast.status).toBe(200);
      expect(fast.body).toEqual(await devBody(h, member));
      expect(fast.roundTrips).toBeLessThanOrEqual(3);
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'reads claims for a member in three round trips after the claim car leaves the term',
    async () => {
      h = await seededPolicy([]);
      await fileClaim(h, { claimDate: '2024-02-01', claimType: 'collision', vehicleId: B });
      await fileClaim(h, { claimDate: '2024-03-01', claimType: 'collision', vehicleId: A });
      const [termId] = h.termIds as [string];
      const edit = await h.ctx.authed('PUT', `/api/v1/insurance/${h.policyId}/terms/${termId}`, {
        vehicleCoverage: { vehicleIds: [A] },
      });
      expect(edit.status).toBe(200);
      const member = await createInvitee(h.ctx, 'claims-moved');
      for (const car of [A, B]) await shareCar(h.ctx, car, member, 'viewer');
      await overrideOn(h.ctx, A, member, 'vehicle.insurance.read', 'allow');
      await h.ctx.sql.run(
        "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES ('po-b', ?, 'vehicle', ?, 'vehicle.insurance.read', 'allow')",
        [member.id, B]
      );
      const fast = await claimsAs(h, member);
      expect(fast.status).toBe(200);
      expect(fast.body).toEqual(await devBody(h, member));
      expect((fast.body as { count: number }).count).toBe(2);
      expect(fast.roundTrips).toBeLessThanOrEqual(3);
    },
    SETUP_TIMEOUT_MS
  );

  test.each([
    ['claim-tie-1', 'claim-tie-2'],
    ['claim-tie-2', 'claim-tie-1'],
  ])(
    'orders claims on the same date newest filed first, then by id (%s filed before %s)',
    async (secondId, thirdId) => {
      h = await seededPolicy([]);
      const day = '2024-03-01';
      const filedAt = ['2025-06-15T10:00:00Z', '2025-06-15T11:00:00Z', '2025-06-15T11:00:00Z'];
      for (const [i, at] of filedAt.entries()) {
        setSystemTime(new Date(at));
        await fileClaim(h, { claimDate: day, claimType: 'other', payoutAmount: i + 1 });
      }
      await fileClaim(h, { claimDate: '2024-04-01', claimType: 'theft' });
      const [first, second, third, later] = h.claimIds as [string, string, string, string];
      await renameClaim(h, second, secondId);
      await renameClaim(h, third, thirdId);
      const fast = await claimsAs(h, null);
      const ids = (fast.body as { data: { id: string }[] }).data.map((claim) => claim.id);
      expect(ids).toEqual([later, 'claim-tie-2', 'claim-tie-1', first]);
    },
    SETUP_TIMEOUT_MS
  );
});
