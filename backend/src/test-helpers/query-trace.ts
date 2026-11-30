import { appContext } from '../app-context';
import { OPENING, TRANSACTION_CONTROL } from '../db/async-sqlite';
import * as schema from '../db/schema';
import { traceStatements } from '../db/statement-count';
import { type DataEnvelope, json, type TestApp } from './http-client';
import { createInvitee, type Invitee } from './invitee';
import { shareCar } from './members';

export interface AuditData {
  vehicleIds: string[];
  evId: string;
  sharedId: string;
  editor: Invitee;
}

export interface QueryTrace {
  status: number;
  statements: number;
  roundTrips: number;
  afterResponse: number;
  repeated: { sql: string; times: number }[];
  sql: string[];
}

const CARS = [
  { make: 'Honda', model: 'Civic', year: 2019 },
  { make: 'Toyota', model: 'Camry', year: 2021 },
  { make: 'Ford', model: 'F-150', year: 2018 },
  { make: 'Tesla', model: 'Model 3', year: 2023, vehicleType: 'electric' },
  { make: 'Kia', model: 'Soul', year: 2020 },
];
const CATEGORIES = ['fuel', 'maintenance', 'insurance', 'parking', 'tolls', 'misc'];
const DAY_MS = 86_400_000;
const CHUNK = 250;

export async function seedAuditData(ctx: TestApp, expensesPerCar = 2000): Promise<AuditData> {
  const vehicleIds: string[] = [];
  for (const car of CARS) {
    const res = await ctx.authed('POST', '/api/v1/vehicles', { ...car, initialMileage: 1000 });
    vehicleIds.push((await json<DataEnvelope<{ id: string }>>(res)).data.id);
  }
  const db = appContext().asyncDb;
  const start = Date.UTC(2020, 0, 1);
  for (const [carIndex, vehicleId] of vehicleIds.entries()) {
    const electric = carIndex === 3;
    const rows = Array.from({ length: expensesPerCar }, (_, i) => {
      const category = CATEGORIES[i % CATEGORIES.length] as string;
      const fuel = category === 'fuel';
      return {
        id: `audit-${carIndex}-${i}`,
        vehicleId,
        userId: ctx.user.id,
        createdBy: ctx.user.id,
        category,
        date: new Date(start + i * DAY_MS),
        mileage: fuel ? 1000 + i * 40 : null,
        expenseAmount: 1000 + ((i * 37) % 9000),
        volume: fuel ? (electric ? 40 : 10) : null,
        fuelType: fuel && !electric ? '87 (Regular)' : null,
      };
    });
    for (let i = 0; i < rows.length; i += CHUNK) {
      await db.insert(schema.expenses).values(rows.slice(i, i + CHUNK));
    }
  }
  const sharedId = vehicleIds[4] as string;
  const editor = await createInvitee(ctx, 'audit-editor');
  await shareCar(ctx, sharedId, editor, 'editor');
  return { vehicleIds, evId: vehicleIds[3] as string, sharedId, editor };
}

const isControl = (text: string) => OPENING.test(text) || TRANSACTION_CONTROL.test(text);
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export async function traceRequest(send: () => Promise<Response>): Promise<QueryTrace> {
  await (await send()).arrayBuffer();
  const { result, sent } = await traceStatements(async () => {
    const res = await send();
    await res.arrayBuffer();
    return res.status;
  });
  const beforeResponse = sent.length;
  await new Promise((resolve) => setTimeout(resolve, 50));
  const sql = sent.map(oneLine);
  const times = new Map<string, number>();
  for (const text of sql) if (!isControl(text)) times.set(text, (times.get(text) ?? 0) + 1);
  const repeated = [...times]
    .filter(([, n]) => n > 1)
    .map(([text, n]) => ({ sql: text, times: n }))
    .sort((a, b) => b.times - a.times);
  return {
    status: result,
    statements: sql.filter((text) => !isControl(text)).length,
    roundTrips: sql.length,
    afterResponse: sql.length - beforeResponse,
    repeated,
    sql,
  };
}
