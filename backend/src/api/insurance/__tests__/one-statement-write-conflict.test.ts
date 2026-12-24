import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { rawAll } from '../../../db/dialect';
import { ON_POSTGRES, SETUP_TIMEOUT_MS } from '../../../test-helpers/http-client';
import { rolledBackByServer } from '../write-rollback';
import { noChanges, type PolicyChanges, WRITE_CONFLICT, writeStatement } from '../write-statement';
import { CARS, createPolicy, type Harness, newHarness } from './parity-harness';

const [A] = CARS as [string];

let h: Harness | undefined;

afterEach(() => {
  h?.ctx.close();
  h = undefined;
  setSystemTime();
});

async function seeded(): Promise<Harness> {
  const harness = await newHarness();
  await createPolicy(harness, {
    company: 'Conflict Mutual',
    terms: [
      {
        startDate: '2024-01-01T00:00:00.000Z',
        endDate: '2025-01-01T00:00:00.000Z',
        totalCost: 900,
        vehicleCoverage: { vehicleIds: [A] },
      },
    ],
  });
  return harness;
}

async function failureOf(harness: Harness, changes: PolicyChanges): Promise<unknown> {
  const statement = writeStatement(changes, { userId: harness.ctx.user.id, activeCars: [] });
  return rawAll(appContext().asyncDb, statement).then(
    () => null,
    (error: unknown) => error
  );
}

async function agentOf(harness: Harness, termId: string): Promise<unknown> {
  const [row] = (await harness.ctx.sql.all('SELECT agent_name FROM insurance_terms WHERE id = ?', [
    termId,
  ])) as { agent_name: unknown }[];
  return row?.agent_name;
}

describe.if(ON_POSTGRES)('a one-statement write whose planned rows changed underneath it', () => {
  test(
    'rolls back every change when the target policy update finds no row',
    async () => {
      h = await seeded();
      const termId = h.termIds[0] as string;
      const changes = noChanges();
      changes.policyUpdate = { key: { id: 'gone-policy' }, set: { company: 'Renamed' } };
      changes.termUpdates.push({ key: { id: termId }, set: { agentName: 'Changed' } });
      const error = await failureOf(h, changes);
      expect(rolledBackByServer(error)).toBe(true);
      expect(String((error as Error).message)).toContain(WRITE_CONFLICT);
      expect(await agentOf(h, termId)).toBeNull();
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'leaves a confirmed legacy coverage alone and rolls the edit back',
    async () => {
      h = await seeded();
      const termId = h.termIds[0] as string;
      const id = `legacy-ded-${termId}`;
      await h.ctx.sql.run(
        "INSERT INTO insurance_coverages (id, term_id, code, deductible, label, from_before) VALUES (?, ?, 'other', 50000, 'Deductible', false)",
        [id, termId]
      );
      const changes = noChanges();
      changes.termUpdates.push({ key: { id: termId }, set: { agentName: 'Changed' } });
      changes.covUpdates.push({ key: { id }, set: { deductible: 90000 } });
      const error = await failureOf(h, changes);
      expect(rolledBackByServer(error)).toBe(true);
      const [coverage] = (await h.ctx.sql.all(
        'SELECT deductible, from_before FROM insurance_coverages WHERE id = ?',
        [id]
      )) as { deductible: unknown; from_before: unknown }[];
      expect(Number(coverage?.deductible)).toBe(50000);
      expect(await agentOf(h, termId)).toBeNull();
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'a database error that never reached the server is not treated as a rollback',
    () => {
      expect(rolledBackByServer(new Error('Connection closed'))).toBe(false);
    },
    SETUP_TIMEOUT_MS
  );
});
