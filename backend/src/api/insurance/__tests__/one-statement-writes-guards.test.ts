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

const withPolicyOf =
  (body: typeof policy): Step =>
  async (h) => {
    await h.ctx.sql.run(
      "INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, 'USD') ON CONFLICT (user_id) DO UPDATE SET currency_unit = 'USD'",
      [h.ctx.user.id]
    );
    await createPolicy(h, body);
  };

const withPolicy = withPolicyOf(policy);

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
  atScale?: boolean;
  status?: number;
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
    name: 'a term for another car added after a policy delete is checked',
    setup: withPolicy,
    race: async (h) => {
      await h.ctx.sql.run(
        "INSERT INTO insurance_terms (id, policy_id, start_date, end_date, status, refund_total) VALUES ('raced-term', ?, ?, ?, 'active', 0)",
        [h.policyId, 1_767_225_600, 1_798_761_600]
      );
      await h.ctx.sql.run(
        "INSERT INTO insurance_term_vehicles (term_id, vehicle_id) VALUES ('raced-term', ?)",
        [C]
      );
    },
    send: (h) => h.request('DELETE', `/api/v1/insurance/${h.policyId}`),
    status: 200,
  },
  {
    name: 'a car added to a term after its delete is checked',
    setup: withPolicy,
    race: (h) =>
      h.ctx.sql.run('INSERT INTO insurance_term_vehicles (term_id, vehicle_id) VALUES (?, ?)', [
        h.termIds[0],
        C,
      ]),
    send: (h) => h.request('DELETE', `/api/v1/insurance/${h.policyId}/terms/${h.termIds[0]}`),
    status: 200,
  },
  {
    name: 'a currency change to the same scale after the check',
    setup: withPolicy,
    race: currency('EUR'),
    atScale: true,
    send: termEdit,
  },
  {
    name: 'a currency change to another scale after the check',
    setup: withPolicy,
    race: currency('JPY'),
    atScale: true,
    send: renewal,
  },
  {
    name: 'a currency change while creating a policy',
    setup: withPolicy,
    race: currency('JPY'),
    atScale: true,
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
    atScale: true,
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
        const raced = await outcomeOf(
          race.setup,
          race.send,
          true,
          race.race,
          undefined,
          race.atScale
        );
        const slow = await outcomeOf(
          race.setup,
          race.send,
          false,
          race.race,
          undefined,
          race.atScale
        );
        expect(normalized({ ...raced, roundTrips: 0 })).toBe(
          normalized({ ...slow, roundTrips: 0 })
        );
        if (race.status) expect(raced.status).toBe(race.status);
        if (ON_POSTGRES) expect(raced.roundTrips).toBeGreaterThan(3);
      },
      SETUP_TIMEOUT_MS
    );
  }
});

describe('a currency change to another scale after a term edit is priced', () => {
  test(
    'answers 409 and keeps the premium and its receipt',
    async () => {
      const withReceipt: Step = async (h) => {
        await withPolicy(h);
        const [premium] = await h.premiumIds(h.termIds[0] as string);
        await attachPhoto(h, 'expense', premium as string);
      };
      const send: Send = (h) =>
        h.request('PUT', `/api/v1/insurance/${h.policyId}/terms/${h.termIds[0]}`, {
          totalCost: 1500,
        });
      const fast = await outcomeOf(withReceipt, send, true, currency('JPY'), undefined, true);
      const slow = await outcomeOf(withReceipt, send, false, currency('JPY'), undefined, true);
      expect(fast.status).toBe(409);
      expect(fast.tables.premiums).toHaveLength(2);
      expect(fast.tables.photos).toHaveLength(1);
      expect(fast.deletedFiles).toEqual([]);
      expect(normalized({ ...fast, roundTrips: 0 })).toBe(normalized({ ...slow, roundTrips: 0 }));
    },
    SETUP_TIMEOUT_MS
  );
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
      expect(normalized({ ...fast, roundTrips: 0 })).toBe(normalized({ ...slow, roundTrips: 0 }));
      expect(fast.tables.terms).toHaveLength(1);
    },
    SETUP_TIMEOUT_MS
  );
});

async function failingPremiumDeletes(h: Harness): Promise<void> {
  if (ON_POSTGRES) {
    await h.ctx.sql.run(
      "CREATE FUNCTION fail_premium_delete() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fail'; END $$ LANGUAGE plpgsql"
    );
    await h.ctx.sql.run(
      'CREATE TRIGGER fail_premium_delete BEFORE DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION fail_premium_delete()'
    );
    return;
  }
  await h.ctx.sql.run(
    "CREATE TRIGGER fail_premium_delete BEFORE DELETE ON expenses BEGIN SELECT RAISE(ABORT, 'fail'); END"
  );
}

async function workingPremiumDeletes(h: Harness): Promise<void> {
  if (ON_POSTGRES) {
    await h.ctx.sql.run('DROP TRIGGER fail_premium_delete ON expenses');
    await h.ctx.sql.run('DROP FUNCTION fail_premium_delete()');
    return;
  }
  await h.ctx.sql.run('DROP TRIGGER fail_premium_delete');
}

const withReceipt: Step = async (h) => {
  await withPolicy(h);
  const [premium] = await h.premiumIds(h.termIds[0] as string);
  await attachPhoto(h, 'expense', premium as string);
};

const repriced: Send = (h) =>
  h.request('PUT', `/api/v1/insurance/${h.policyId}/terms/${h.termIds[0]}`, { totalCost: 1500 });

describe('a premium replacement on the one-statement path', () => {
  test(
    'that fails keeps the old premium and its receipt, like the transaction path',
    async () => {
      const failing: Step = async (h) => {
        await withReceipt(h);
        await failingPremiumInserts(h);
      };
      const fast = await outcomeOf(failing, repriced, true, undefined, workingPremiumInserts);
      const slow = await outcomeOf(failing, repriced, false, undefined, workingPremiumInserts);
      expect(fast.status).toBe(500);
      expect(fast.tables.premiums).toHaveLength(2);
      expect(fast.tables.photos).toHaveLength(1);
      expect(fast.deletedFiles).toEqual([]);
      expect(normalized({ ...fast, roundTrips: 0 })).toBe(normalized({ ...slow, roundTrips: 0 }));
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'removes a receipt attached after the permission check, like the transaction path',
    async () => {
      const lateReceipt: Step = async (h) => {
        const [premium] = await h.premiumIds(h.termIds[0] as string);
        await attachPhoto(h, 'expense', premium as string);
      };
      const fast = await outcomeOf(withPolicy, repriced, true, lateReceipt);
      const slow = await outcomeOf(withPolicy, repriced, false, lateReceipt);
      expect(fast.status).toBe(200);
      expect(fast.tables.photos).toEqual([]);
      expect(fast.deletedFiles).toEqual(['files/photo-1.jpg']);
      expect(normalized(fast)).toBe(normalized({ ...slow, roundTrips: fast.roundTrips }));
      if (ON_POSTGRES) expect(fast.roundTrips).toBeLessThanOrEqual(3);
    },
    SETUP_TIMEOUT_MS
  );
});

describe('a policy delete whose premium delete fails', () => {
  test(
    'answers like the transaction path and keeps the rows and stored files it had',
    async () => {
      const failing: Step = async (h) => {
        await withPolicy(h);
        await attachPhoto(h, 'insurance_policy', h.policyId);
        await failingPremiumDeletes(h);
      };
      const send: Send = (h) => h.request('DELETE', `/api/v1/insurance/${h.policyId}`);
      const fast = await outcomeOf(failing, send, true, undefined, workingPremiumDeletes);
      const slow = await outcomeOf(failing, send, false, undefined, workingPremiumDeletes);
      expect(fast.status).toBe(500);
      expect(fast.tables.premiums).toHaveLength(2);
      expect(normalized({ ...fast, roundTrips: 0 })).toBe(normalized({ ...slow, roundTrips: 0 }));
    },
    SETUP_TIMEOUT_MS
  );
});

const withUnassignedClaim: Step = async (h) => {
  await withPolicy(h);
  await fileClaim(h, { claimDate: '2024-03-01', claimType: 'collision' });
};

const handOverB: Step = async (h) => {
  const [owner] = (await h.ctx.sql.all('SELECT user_id FROM vehicles WHERE id = ?', [
    STRANGER_CAR,
  ])) as { user_id: string }[];
  await h.ctx.sql.run('UPDATE vehicles SET user_id = ? WHERE id = ?', [owner?.user_id, B]);
  await h.ctx.sql.run('DELETE FROM insurance_term_vehicles WHERE vehicle_id = ?', [B]);
  await h.ctx.sql.run('UPDATE insurance_claims SET vehicle_id = NULL WHERE vehicle_id = ?', [B]);
};

const claimMovedToB: Send = (h) =>
  h.request('PUT', `/api/v1/insurance/${h.policyId}/claims/${h.claimIds[0]}`, { vehicleId: B });

describe('a car handed over after a claim edit is checked', () => {
  for (const fast of [true, false]) {
    test(
      `never stores the handed-over car on the claim (${fast ? 'one statement' : 'transaction path'})`,
      async () => {
        const outcome = await outcomeOf(
          withUnassignedClaim,
          claimMovedToB,
          fast,
          handOverB,
          undefined,
          true
        );
        expect(outcome.status, JSON.stringify(outcome.body)).toBe(404);
        expect(outcome.tables.claims).toEqual([
          expect.objectContaining({ id: outcome.seeded.claimIds[0], vehicle_id: null }),
        ]);
      },
      SETUP_TIMEOUT_MS
    );
  }
});

const filing =
  (body: (h: Harness) => Record<string, unknown>): Send =>
  (h) =>
    h.request('POST', `/api/v1/insurance/${h.policyId}/claims`, {
      claimDate: '2024-03-01',
      claimType: 'collision',
      ...body(h),
    });

const filedOnTermForB = filing((h) => ({ vehicleId: B, termId: h.termIds[0] }));
const filedOnTermOnly = filing((h) => ({ termId: h.termIds[0] }));

const racedFiling =
  (send: Send, race: Step): Send =>
  async (h) => {
    const claims = repos().insuranceClaims;
    const createIfCurrency = claims.createIfCurrency.bind(claims);
    const raced = spyOn(claims, 'createIfCurrency').mockImplementationOnce(async (...args) => {
      await race(h);
      return createIfCurrency(...args);
    });
    try {
      return await send(h);
    } finally {
      raced.mockRestore();
    }
  };

const withBOnTwoTerms = withPolicyOf({
  ...policy,
  terms: [
    ...policy.terms,
    {
      startDate: '2025-01-01T00:00:00.000Z',
      endDate: '2026-01-01T00:00:00.000Z',
      totalCost: 1200,
      policyNumber: 'RACE-2',
      vehicleCoverage: { vehicleIds: [B] },
    },
  ],
});

const UNCOVER_CAR = 'DELETE FROM insurance_term_vehicles WHERE term_id = ? AND vehicle_id = ?';
const uncoverBOnFirstTerm: Step = (h) => h.ctx.sql.run(UNCOVER_CAR, [h.termIds[0], B]);
const deleteFirstTerm: Step = (h) =>
  h.ctx.sql.run('DELETE FROM insurance_terms WHERE id = ?', [h.termIds[0]]);

interface CoverageRace {
  name: string;
  setup: Step;
  send: Send;
  race: Step;
  message: string;
}

const COVERAGE_RACES: CoverageRace[] = [
  {
    name: 'the car taken off the term',
    setup: withPolicy,
    send: filedOnTermForB,
    race: uncoverBOnFirstTerm,
    message: 'That term does not cover this vehicle',
  },
  {
    name: 'the car taken off the term but still covered by another term',
    setup: withBOnTwoTerms,
    send: filedOnTermForB,
    race: uncoverBOnFirstTerm,
    message: 'That term does not cover this vehicle',
  },
  {
    name: 'the term deleted',
    setup: withPolicy,
    send: filedOnTermForB,
    race: deleteFirstTerm,
    message: 'That term is not on this policy',
  },
  {
    name: 'the term deleted from a filing with no car',
    setup: withPolicy,
    send: filedOnTermOnly,
    race: deleteFirstTerm,
    message: 'That term is not on this policy',
  },
];

describe('a claim filed while its coverage changes after the check', () => {
  for (const { name, setup, send, race, message } of COVERAGE_RACES) {
    test(
      `rejects the filing with ${name} on both paths and stores no claim`,
      async () => {
        const fast = await outcomeOf(setup, racedFiling(send, race), true);
        const slow = await outcomeOf(setup, send, false, race, undefined, true);
        for (const outcome of [fast, slow]) {
          expect(outcome.status, JSON.stringify(outcome.body)).toBe(400);
          expect(JSON.stringify(outcome.body)).toContain(message);
          expect(outcome.tables.claims).toEqual([]);
        }
        expect(normalized({ ...fast, roundTrips: 0 })).toBe(normalized({ ...slow, roundTrips: 0 }));
      },
      SETUP_TIMEOUT_MS
    );
  }
});
