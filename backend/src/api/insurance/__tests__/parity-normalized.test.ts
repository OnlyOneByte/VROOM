import { describe, expect, test } from 'bun:test';
import { normalized, type Outcome } from './parity-harness';

const fixedId = (n: number) => `fixed${String(n).padStart(19, '0')}`;

function outcome(policyNumber: string, termId: string, createdIds: string[]): Outcome {
  const term = { id: termId, policyNumber, policyId: 'policy-1' };
  const claim = { id: 'claim-1', termId, description: 'filed' };
  return {
    status: 201,
    body: { success: true, data: { id: 'policy-1', terms: [term], claims: [claim] } },
    tables: {
      terms: [{ id: termId, policy_number: policyNumber }],
      claims: [{ id: 'claim-1', term_id: termId }],
    },
    deletedFiles: [],
    roundTrips: 0,
    seeded: { policyId: 'policy-1', termIds: [termId], claimIds: [] },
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

  test('keeps policy numbers distinct when each one is exactly an id the write issued', () => {
    const [first, second] = [fixedId(3), fixedId(7)];
    expect(first).toHaveLength(24);
    expect(normalized(outcome(first, first, [first]))).not.toBe(
      normalized(outcome(second, second, [second]))
    );
  });

  test('keeps policy numbers distinct when they contain an id the write issued', () => {
    const [first, second] = [fixedId(3), fixedId(7)];
    expect(normalized(outcome(`ref ${first}`, first, [first]))).not.toBe(
      normalized(outcome(`ref ${second}`, second, [second]))
    );
  });

  test('masks the issued ids in id and reference fields, so their sequence number does not matter', () => {
    const [first, second] = [fixedId(3), fixedId(7)];
    const labelled = normalized(outcome('pn-1', first, [first]));
    expect(labelled).toBe(normalized(outcome('pn-1', second, [second])));
    expect(labelled).not.toContain(first);
  });

  test('compares an id issued before the write literally', () => {
    const [first, second] = [fixedId(3), fixedId(7)];
    expect(normalized(outcome('pn-1', first, []))).not.toBe(
      normalized(outcome('pn-1', second, []))
    );
  });
});
