import { describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { ON_POSTGRES, SETUP_TIMEOUT_MS } from '../../../test-helpers/http-client';
import {
  attachPhoto,
  CARS,
  createPolicy,
  fileClaim,
  type Harness,
  normalized,
  outcomeOf,
  type Send,
  STRANGER_CAR,
  type Step,
} from './parity-harness';

const [A, B, C] = CARS as [string, string, string];

const policy = {
  company: 'Race Mutual',
  terms: [
    {
      startDate: '2024-01-01T00:00:00.000Z',
      endDate: '2025-01-01T00:00:00.000Z',
      totalCost: 1000,
      policyNumber: 'RACE-1',
      vehicleCoverage: { vehicleIds: [A, B] },
    },
  ],
};

const withPolicy: Step = async (h) => {
  await h.ctx.sql.run(
    "INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, 'USD') ON CONFLICT (user_id) DO UPDATE SET currency_unit = 'USD'",
    [h.ctx.user.id]
  );
  await createPolicy(h, policy);
};

const withClaim: Step = async (h) => {
  await withPolicy(h);
  await fileClaim(h, { claimDate: '2024-03-01', claimType: 'collision', vehicleId: A });
};

const renewal = (h: Harness) =>
  h.request('POST', `/api/v1/insurance/${h.policyId}/terms`, {
    startDate: '2025-01-01T00:00:00.000Z',
    endDate: '2026-01-01T00:00:00.000Z',
    totalCost: 1200,
    vehicleCoverage: { vehicleIds: [A, C] },
  });

const termEdit = (h: Harness) =>
  h.request('PUT', `/api/v1/insurance/${h.policyId}/terms/${h.termIds[0]}`, {
    totalCost: 1300,
    vehicleCoverage: { vehicleIds: [A, C] },
  });

const currency =
  (code: string): Step =>
  async (h) => {
    await h.ctx.sql.run('UPDATE user_preferences SET currency_unit = ? WHERE user_id = ?', [
      code,
      h.ctx.user.id,
    ]);
  };

interface Race {
  name: string;
  setup: Step;
  race: Step;
  send: Send;
}

const RACES: Race[] = [
  {
    name: 'another term edited after the check',
    setup: withPolicy,
    race: (h) =>
      h.ctx.sql.run("UPDATE insurance_terms SET agent_name = 'Moved' WHERE id = ?", [h.termIds[0]]),
    send: renewal,
  },
  {
    name: 'a premium edited after the check',
    setup: withPolicy,
    race: async (h) => {
      const [expense] = await h.premiumIds(h.termIds[0] as string);
      await h.ctx.sql.run('UPDATE expenses SET expense_amount = 40000 WHERE id = ?', [expense]);
    },
    send: (h) =>
      h.request('PUT', `/api/v1/insurance/${h.policyId}/terms/${h.termIds[0]}`, {
        agentPhone: '555-0101',
      }),
  },
  {
    name: 'a term added after the check',
    setup: withPolicy,
    race: (h) =>
      h.ctx.sql.run(
        "INSERT INTO insurance_terms (id, policy_id, start_date, end_date, status, refund_total) VALUES ('raced-term', ?, ?, ?, 'active', 0)",
        [h.policyId, 1_767_225_600, 1_798_761_600]
      ),
    send: (h) => h.request('PUT', `/api/v1/insurance/${h.policyId}`, { company: 'Renamed' }),
  },
  {
    name: 'a currency change to the same scale after the check',
    setup: withPolicy,
    race: currency('EUR'),
    send: termEdit,
  },
  {
    name: 'a currency change to another scale after the check',
    setup: withPolicy,
    race: currency('JPY'),
    send: renewal,
  },
  {
    name: 'a currency change while creating a policy',
    setup: withPolicy,
    race: currency('JPY'),
    send: (h) => h.request('POST', '/api/v1/insurance', { ...policy, company: 'Second Mutual' }),
  },
  {
    name: 'a car archived after the check',
    setup: withPolicy,
    race: (h) => h.ctx.sql.run('UPDATE vehicles SET archived_at = 1700000000 WHERE id = ?', [C]),
    send: termEdit,
  },
  {
    name: 'a car handed over after the check',
    setup: withPolicy,
    race: async (h) => {
      const [owner] = (await h.ctx.sql.all('SELECT user_id FROM vehicles WHERE id = ?', [
        STRANGER_CAR,
      ])) as { user_id: string }[];
      await h.ctx.sql.run('UPDATE vehicles SET user_id = ? WHERE id = ?', [owner?.user_id, C]);
    },
    send: renewal,
  },
  {
    name: 'a claim moved to another car after the check',
    setup: withClaim,
    race: (h) =>
      h.ctx.sql.run('UPDATE insurance_claims SET vehicle_id = ? WHERE id = ?', [B, h.claimIds[0]]),
    send: (h) =>
      h.request('PUT', `/api/v1/insurance/${h.policyId}/claims/${h.claimIds[0]}`, {
        vehicleId: A,
        status: 'settled',
      }),
  },
  {
    name: 'a claim currency change after the check',
    setup: withClaim,
    race: currency('JPY'),
    send: (h) =>
      h.request('PUT', `/api/v1/insurance/${h.policyId}/claims/${h.claimIds[0]}`, {
        payoutAmount: 10,
      }),
  },
];

describe('a change between the check and the one-statement write', () => {
  for (const race of RACES) {
    test(
      `${race.name} writes nothing and takes the transaction path`,
      async () => {
        const raced = await outcomeOf(race.setup, race.send, true, race.race);
        const slow = await outcomeOf(race.setup, race.send, false, race.race);
        expect(normalized({ ...raced, roundTrips: 0 }, raced.userId)).toBe(
          normalized({ ...slow, roundTrips: 0 }, slow.userId)
        );
        if (ON_POSTGRES) expect(raced.roundTrips).toBeGreaterThan(3);
      },
      SETUP_TIMEOUT_MS
    );
  }
});

async function failingPremiumInserts(h: Harness): Promise<void> {
  if (ON_POSTGRES) {
    await h.ctx.sql.run(
      "CREATE FUNCTION fail_premium() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fail'; END $$ LANGUAGE plpgsql"
    );
    await h.ctx.sql.run(
      'CREATE TRIGGER fail_premium BEFORE INSERT ON expenses FOR EACH ROW EXECUTE FUNCTION fail_premium()'
    );
    return;
  }
  await h.ctx.sql.run(
    "CREATE TRIGGER fail_premium BEFORE INSERT ON expenses BEGIN SELECT RAISE(ABORT, 'fail'); END"
  );
}

async function workingPremiumInserts(h: Harness): Promise<void> {
  if (ON_POSTGRES) {
    await h.ctx.sql.run('DROP TRIGGER fail_premium ON expenses');
    await h.ctx.sql.run('DROP FUNCTION fail_premium()');
    return;
  }
  await h.ctx.sql.run('DROP TRIGGER fail_premium');
}

describe('a one-statement write that fails', () => {
  test(
    'leaves nothing behind and answers like the transaction path',
    async () => {
      const failing: Step = async (h) => {
        await withPolicy(h);
        await failingPremiumInserts(h);
      };
      const fast = await outcomeOf(failing, renewal, true, undefined, workingPremiumInserts);
      const slow = await outcomeOf(failing, renewal, false, undefined, workingPremiumInserts);
      expect(fast.status).toBe(500);
      expect(normalized({ ...fast, roundTrips: 0 }, fast.userId)).toBe(
        normalized({ ...slow, roundTrips: 0 }, slow.userId)
      );
      expect(fast.tables.terms).toHaveLength(1);
    },
    SETUP_TIMEOUT_MS
  );
});

describe('a policy delete whose statement fails', () => {
  test(
    'keeps its photos and their stored files',
    async () => {
      const failing: Step = async (h) => {
        await withPolicy(h);
        await attachPhoto(h, 'insurance_policy', h.policyId);
      };
      const send: Send = async (h) => {
        const failed = spyOn(repos().insurancePolicies, 'delete');
        failed.mockRejectedValue(new Error('forced row failure'));
        try {
          return await h.request('DELETE', `/api/v1/insurance/${h.policyId}`);
        } finally {
          failed.mockRestore();
        }
      };
      const outcome = await outcomeOf(failing, send, true);
      expect(outcome.status).toBe(500);
      expect(outcome.tables.photos).toHaveLength(1);
      expect(outcome.tables.policies).toHaveLength(1);
      expect(outcome.deletedFiles).toEqual([]);
    },
    SETUP_TIMEOUT_MS
  );
});
