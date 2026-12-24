import { describe, expect, test } from 'bun:test';
import { normalized, type Outcome } from './parity-harness';

const fixedId = (n: number) => `fixed${String(n).padStart(19, '0')}`;

function outcome(policyNumber: string, termId: string, createdIds: string[]): Outcome {
  const term = { id: termId, policyNumber, policyId: 'policy-1' };
  return {
    status: 201,
    body: { success: true, data: { id: 'policy-1', terms: [term] } },
    tables: { terms: [{ id: termId, policy_number: policyNumber }] },
    deletedFiles: [],
    roundTrips: 0,
    seeded: { policyId: 'policy-1', termIds: [], claimIds: [] },
    createdIds,
  };
}

describe('the parity comparison', () => {
  test('keeps two different 24-character lowercase policy numbers distinct', () => {
    const first = 'k3h9x0qv8m2z7w1r5t6y4u0p';
    const second = 'p0u4y6t5r1w7z2m8vq0x9h3k';
    expect(first).toHaveLength(24);
    expect(second).toHaveLength(24);
    const id = fixedId(3);
    expect(normalized(outcome(first, id, [id]))).not.toBe(normalized(outcome(second, id, [id])));
  });

  test('keeps policy numbers distinct when they contain an id the write issued', () => {
    const [first, second] = [fixedId(3), fixedId(7)];
    expect(normalized(outcome(`ref ${first}`, first, [first]))).not.toBe(
      normalized(outcome(`ref ${second}`, second, [second]))
    );
  });

  test('masks only the ids the write issued, so their sequence number does not matter', () => {
    const [first, second] = [fixedId(3), fixedId(7)];
    expect(normalized(outcome('pn-1', first, [first]))).toBe(
      normalized(outcome('pn-1', second, [second]))
    );
  });

  test('compares an id issued before the write literally', () => {
    const [first, second] = [fixedId(3), fixedId(7)];
    expect(normalized(outcome('pn-1', first, []))).not.toBe(
      normalized(outcome('pn-1', second, []))
    );
  });
});
