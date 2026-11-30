import { expect, test } from 'bun:test';
import { createTestApp, ON_POSTGRES } from '../test-helpers/http-client';
import { seedAuditData, traceRequest } from '../test-helpers/query-trace';

test.skipIf(!process.env.QUERY_TRACE)(
  'trace database round trips per route',
  async () => {
    const ctx = await createTestApp();
    const data = await seedAuditData(ctx);
    const [first] = data.vehicleIds;
    const routes: [string, () => Promise<Response>][] = [
      ['GET /api/v1/expenses', () => ctx.authed('GET', `/api/v1/expenses?vehicleId=${first}`)],
    ];
    const results: Record<string, unknown> = {};
    for (const [key, send] of routes) {
      const trace = await traceRequest(send);
      expect(trace.status, key).toBeLessThan(400);
      results[key] = trace;
    }
    const out = { db: ON_POSTGRES ? 'postgres' : 'sqlite', routes: results };
    await Bun.write(process.env.QUERY_TRACE as string, `${JSON.stringify(out, null, 2)}\n`);
  },
  600_000
);
