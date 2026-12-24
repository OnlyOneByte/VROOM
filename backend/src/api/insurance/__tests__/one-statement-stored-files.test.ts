import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { ON_POSTGRES, SETUP_TIMEOUT_MS } from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import { attachPhoto, CARS, createPolicy, type Harness, newHarness } from './parity-harness';

const [A, B] = CARS as [string, string];

let h: Harness | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
  h?.ctx.close();
  h = undefined;
  setSystemTime();
});

async function storedFiles(harness: Harness, entityType?: string): Promise<string[]> {
  const rows = (await harness.ctx.sql.all(
    'SELECT r.storage_ref, p.entity_type FROM photo_refs r JOIN photos p ON p.id = r.photo_id ORDER BY r.storage_ref'
  )) as { storage_ref: string; entity_type: string }[];
  return rows
    .filter((row) => entityType === undefined || row.entity_type === entityType)
    .map((row) => row.storage_ref);
}

function recordStorageDeletes(): string[] {
  const deleted: string[] = [];
  const fake = {
    type: 'fake',
    delete: async ({ externalId }: { externalId: string }) => {
      deleted.push(externalId);
    },
  };
  const spy = spyOn(getStorageProviderRegistry(), 'createProviderInstance').mockResolvedValue(
    fake as never
  );
  restore = () => spy.mockRestore();
  return deleted;
}

async function traced(send: () => Promise<Response>): Promise<Response> {
  let response: Response | undefined;
  const trace = await traceRequest(async () => {
    response = await send();
    return response.clone() as Response;
  }, false);
  if (ON_POSTGRES) expect(trace.roundTrips).toBeLessThanOrEqual(3);
  return response as Response;
}

async function withReceipts(): Promise<Harness> {
  const harness = await newHarness();
  await createPolicy(harness, {
    company: 'Files Mutual',
    terms: [
      {
        startDate: '2024-01-01T00:00:00.000Z',
        endDate: '2025-01-01T00:00:00.000Z',
        totalCost: 1000,
        vehicleCoverage: { vehicleIds: [A, B] },
      },
    ],
  });
  await attachPhoto(harness, 'insurance_policy', harness.policyId);
  const [premium] = await harness.premiumIds(harness.termIds[0] as string);
  await attachPhoto(harness, 'expense', premium as string);
  return harness;
}

describe('stored files removed by an insurance write, through the real provider lookup', () => {
  test(
    'a policy delete removes the files of the policy and its premiums',
    async () => {
      h = await withReceipts();
      const files = await storedFiles(h);
      expect(files).toHaveLength(2);
      const deleted = recordStorageDeletes();
      const harness = h;
      const res = await traced(() =>
        harness.request('DELETE', `/api/v1/insurance/${harness.policyId}`)
      );
      expect(res.status).toBe(200);
      expect(deleted.sort()).toEqual(files);
      expect(await h.ctx.sql.all('SELECT id FROM photos')).toEqual([]);
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'a repriced term removes the receipt of the premium it replaces',
    async () => {
      h = await withReceipts();
      const receipts = await storedFiles(h, 'expense');
      expect(receipts).toHaveLength(1);
      const deleted = recordStorageDeletes();
      const harness = h;
      const res = await traced(() =>
        harness.request(
          'PUT',
          `/api/v1/insurance/${harness.policyId}/terms/${harness.termIds[0]}`,
          { totalCost: 1500 }
        )
      );
      expect(res.status).toBe(200);
      expect(deleted).toEqual(receipts);
    },
    SETUP_TIMEOUT_MS
  );
});
