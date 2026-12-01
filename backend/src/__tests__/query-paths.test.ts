import { expect, test } from 'bun:test';
import { setPushSenderForTest, settlePushDeliveries } from '../api/push/push-service';
import { isPublicRule, ROUTE_PERMISSIONS } from '../permissions/route-map';
import { createTestApp, ON_POSTGRES, requestAs, type TestApp } from '../test-helpers/http-client';
import {
  AUDIT_CARS,
  explainScans,
  type QueryTrace,
  seedAuditData,
  traceRequest,
} from '../test-helpers/query-trace';
import { sendSweepCall } from '../test-helpers/route-bodies';
import { quietPush, sweepConfig, sweepRequests } from '../test-helpers/route-sweep';

const SMALL = 200;
const LARGE = 2000;

async function sweep(
  perCar: number
): Promise<{ ctx: TestApp; traces: Record<string, QueryTrace> }> {
  const ctx = await createTestApp();
  const data = await seedAuditData(ctx, perCar);
  expect(data.expenses).toBe(AUDIT_CARS * perCar);
  const traces: Record<string, QueryTrace> = {};
  for (const key of Object.keys(ROUTE_PERMISSIONS)) {
    const rule = ROUTE_PERMISSIONS[key as keyof typeof ROUTE_PERMISSIONS];
    if (!isPublicRule(rule)) continue;
    const [method = 'GET', template = '/'] = key.split(' ');
    const path = template.replace(/:[A-Za-z]+/g, 'audit');
    traces[key] = await traceRequest(() => ctx.anon(method, path), method === 'GET');
  }
  for (const [key, method, path, call] of sweepRequests(data.members.editor.id)) {
    const { cookie } = await requestAs(ctx, ctx.user.id);
    await (await sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {})).arrayBuffer();
    traces[key] = await traceRequest(
      () => sendSweepCall(ctx.app, cookie, method, path, call ?? {}),
      method === 'GET'
    );
  }
  await settlePushDeliveries();
  return { ctx, traces };
}

test.skipIf(!process.env.QUERY_TRACE)(
  'trace database round trips per route',
  async () => {
    sweepConfig(true);
    setPushSenderForTest(quietPush);
    try {
      const small = await sweep(SMALL);
      const { ctx, traces } = await sweep(LARGE);
      if (ON_POSTGRES) await ctx.sql.run('ANALYZE');
      const explain: Record<string, string[]> = {};
      for (const trace of Object.values(traces)) {
        for (const text of trace.sql) {
          if (text in explain) continue;
          explain[text] = await explainScans(ctx, text);
        }
      }
      const routes = Object.fromEntries(
        Object.entries(traces).map(([key, trace]) => [
          key,
          { ...trace, statementsAtSmall: small.traces[key]?.statements ?? null },
        ])
      );
      const scans = Object.fromEntries(Object.entries(explain).filter(([, s]) => s.length > 0));
      const out = {
        db: ON_POSTGRES ? 'postgres' : 'sqlite',
        perCar: { SMALL, LARGE },
        routes,
        scans,
      };
      await Bun.write(process.env.QUERY_TRACE as string, `${JSON.stringify(out, null, 2)}\n`);
    } finally {
      setPushSenderForTest(null);
      sweepConfig(false);
    }
  },
  1_800_000
);
