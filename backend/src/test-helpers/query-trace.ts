import { appContext } from '../app-context';
import { OPENING, TRANSACTION_CONTROL } from '../db/async-sqlite';
import * as schema from '../db/schema';
import { currentTrace, type LiveTrace, traceStatements } from '../db/statement-count';
import { assignServerRole } from '../permissions/grants';
import { type DataEnvelope, json, ON_POSTGRES, type TestApp } from './http-client';
import type { Members } from './members';
import { seedSweepCar, VEHICLE_ID } from './route-sweep';

export interface AuditData {
  vehicleIds: string[];
  evId: string;
  sharedId: string;
  members: Members;
  expenses: number;
}

export interface QueryTrace {
  status: number;
  statements: number;
  roundTrips: number;
  detached: number;
  repeated: { sql: string; times: number }[];
  sql: string[];
  detachedSql: string[];
}

const CARS = [
  { make: 'Honda', model: 'Civic', year: 2019 },
  { make: 'Ford', model: 'F-150', year: 2018 },
  { make: 'Tesla', model: 'Model 3', year: 2023, vehicleType: 'electric' },
  { make: 'Kia', model: 'Soul', year: 2020 },
];
export const AUDIT_CARS = CARS.length + 1;
const CATEGORIES = ['fuel', 'maintenance', 'insurance', 'parking', 'tolls', 'misc'];
const SPAN_MS = Date.UTC(2024, 4, 31) - Date.UTC(2020, 0, 1);
const CHUNK = 250;

export async function seedAuditData(ctx: TestApp, expensesPerCar = 2000): Promise<AuditData> {
  await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
  const members = await seedSweepCar(ctx);
  const vehicleIds: string[] = [VEHICLE_ID];
  for (const car of CARS) {
    const res = await ctx.authed('POST', '/api/v1/vehicles', { ...car, initialMileage: 1000 });
    vehicleIds.push((await json<DataEnvelope<{ id: string }>>(res)).data.id);
  }
  const evId = vehicleIds[3] as string;
  const db = appContext().asyncDb;
  const start = Date.UTC(2020, 0, 1);
  for (const [carIndex, vehicleId] of vehicleIds.entries()) {
    const electric = vehicleId === evId;
    const rows = Array.from({ length: expensesPerCar }, (_, i) => {
      const category = CATEGORIES[i % CATEGORIES.length] as string;
      const fuel = category === 'fuel';
      return {
        id: `audit-${carIndex}-${i}`,
        vehicleId,
        userId: ctx.user.id,
        createdBy: ctx.user.id,
        category,
        date: new Date(start + Math.floor((i * SPAN_MS) / expensesPerCar)),
        mileage: fuel ? Math.floor((i * 999) / expensesPerCar) : null,
        expenseAmount: 1000 + ((i * 37) % 9000),
        volume: fuel ? (electric ? 40 : 10) : null,
        fuelType: fuel && !electric ? '87 (Regular)' : null,
      };
    });
    for (let i = 0; i < rows.length; i += CHUNK) {
      await db.insert(schema.expenses).values(rows.slice(i, i + CHUNK));
    }
  }
  const counted = await ctx.sql.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM expenses WHERE id LIKE 'audit-%'"
  );
  return { vehicleIds, evId, sharedId: VEHICLE_ID, members, expenses: Number(counted?.n) };
}

const isControl = (text: string) => OPENING.test(text) || TRANSACTION_CONTROL.test(text);
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export async function traceRequest(
  send: () => Promise<Response>,
  warm = true
): Promise<QueryTrace> {
  if (warm) {
    const warmed = await traceStatements(async () => (await send()).arrayBuffer());
    await settleDetached(warmed.live);
  }
  let responsePath = 0;
  const { result, live } = await traceStatements(async () => {
    const res = await send();
    responsePath = currentTrace()?.sent.length ?? 0;
    await res.arrayBuffer();
    return res.status;
  });
  await settleDetached(live);
  const all = live.sent.map(oneLine);
  const sql = all.slice(0, responsePath);
  const times = new Map<string, number>();
  for (const text of all) if (!isControl(text)) times.set(text, (times.get(text) ?? 0) + 1);
  const repeated = [...times]
    .filter(([, n]) => n > 1)
    .map(([text, n]) => ({ sql: text, times: n }))
    .sort((a, b) => b.times - a.times);
  const ridersBefore = live.riders.filter((index) => index < responsePath).length;
  const ridersAfter = live.riders.length - ridersBefore;
  return {
    status: result,
    statements: sql.filter((text) => !isControl(text)).length,
    roundTrips: sql.length - ridersBefore,
    detached: all.length - sql.length - ridersAfter,
    repeated,
    sql,
    detachedSql: all.slice(responsePath),
  };
}

const QUIET_TURNS = 3;
const MAX_TURNS = 10_000;

async function settleDetached(live: LiveTrace): Promise<void> {
  let quiet = 0;
  for (let turn = 0; quiet < QUIET_TURNS; turn++) {
    if (turn > MAX_TURNS) throw new Error('Detached database work never settled');
    const sentBefore = live.sent.length;
    await new Promise((resolve) => setImmediate(resolve));
    const idle = live.pending === 0 && live.sent.length === sentBefore;
    quiet = idle ? quiet + 1 : 0;
  }
}

const EXPLAINABLE = /^(select|with|update|delete)\b/i;
const SQLITE_SCAN = /^SCAN (?!CONSTANT|\()\S+(?: AS \S+)?$/;
const PG_SCAN = /Seq Scan on (\S+)/g;

export async function explainScans(ctx: TestApp, text: string): Promise<string[]> {
  if (!EXPLAINABLE.test(text)) return [];
  try {
    if (ON_POSTGRES) {
      const count = Math.max(0, ...[...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      const rows = await ctx.sql.all<{ 'QUERY PLAN': string }>(
        `EXPLAIN (GENERIC_PLAN) ${text}`,
        Array.from({ length: count }, () => null)
      );
      const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
      return [...plan.matchAll(PG_SCAN)].map((match) => `Seq Scan on ${match[1]}`);
    }
    const rows = await ctx.sql.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`);
    return rows.map((row) => row.detail).filter((detail) => SQLITE_SCAN.test(detail));
  } catch (error) {
    return [`explain failed: ${String(error).slice(0, 120)}`];
  }
}
