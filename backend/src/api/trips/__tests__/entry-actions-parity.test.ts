import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';

const CAR = 'trip-parity-car';

type Level = 'viewer' | 'editor' | 'co_owner';
type Override = { permission: string; effect: 'allow' | 'deny' };
type Flags = { canEdit?: boolean; canDelete?: boolean };
type Row = Flags & { id: string };

interface Setup {
  name: string;
  level?: Level;
  overrides?: Override[];
  demo?: boolean;
}

const AREAS = ['trip', 'odometer'] as const;
type Area = (typeof AREAS)[number];

const everyArea = (action: string, effect: 'allow' | 'deny'): Override[] =>
  AREAS.map((area) => ({ permission: `vehicle.${area}.${action}`, effect }));

const SETUPS: Setup[] = [
  { name: 'the owner' },
  { name: 'the owner on a demo account', demo: true },
  { name: 'a viewer', level: 'viewer' },
  { name: 'an editor', level: 'editor' },
  { name: 'a co-owner', level: 'co_owner' },
  {
    name: 'an editor blocked from deleting',
    level: 'editor',
    overrides: everyArea('delete', 'deny'),
  },
  {
    name: 'a viewer allowed to delete their own',
    level: 'viewer',
    overrides: everyArea('delete_own', 'allow'),
  },
  { name: 'a viewer allowed to edit', level: 'viewer', overrides: everyArea('write', 'allow') },
  {
    name: 'an editor blocked from editing',
    level: 'editor',
    overrides: everyArea('write', 'deny'),
  },
];

let ctx: TestApp;
let counter = 0;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function memberFor(setup: Setup): Promise<Invitee | null> {
  if (setup.demo) {
    const { assignServerRole } = await import('../../../permissions/grants');
    const { appContext } = await import('../../../app-context');
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'demo');
  }
  if (!setup.level) return null;
  const member = await createInvitee(ctx, 'trip-parity');
  await shareCar(ctx, CAR, member, setup.level);
  for (const override of setup.overrides ?? []) {
    await ctx.sql.run(
      "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, ?, 'vehicle', ?, ?, ?)",
      [`po-trip-parity-${++counter}`, member.id, CAR, override.permission, override.effect]
    );
  }
  return member;
}

async function seedEntries(authorId: string | null): Promise<Record<Area, string[]>> {
  const authors = [
    { id: 'owner', createdBy: null },
    { id: 'member', createdBy: authorId },
  ];
  for (const [i, author] of authors.entries()) {
    await ctx.sql.run(
      `INSERT INTO trips (id, vehicle_id, user_id, start_odometer, end_odometer, purpose, trip_date, created_by)
       VALUES (?, ?, ?, ?, ?, 'business', ?, ?)`,
      [
        `trip-${author.id}`,
        CAR,
        ctx.user.id,
        100 * i,
        100 * i + 50,
        1700000000 + i,
        author.createdBy,
      ]
    );
    await ctx.sql.run(
      `INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [`odo-${author.id}`, CAR, ctx.user.id, 1000 + i, 1700000000 + i, author.createdBy]
    );
  }
  return {
    trip: authors.map((a) => `trip-${a.id}`),
    odometer: authors.map((a) => `odo-${a.id}`),
  };
}

async function rowsOf(request: RequestFn, path: string): Promise<Row[]> {
  const res = await request('GET', path);
  return res.status === 200 ? (await json<DataEnvelope<Row[]>>(res)).data : [];
}

const pick = ({ canEdit, canDelete }: Flags): Flags => ({ canEdit, canDelete });

const LISTS: Record<Area, string[]> = {
  trip: [`/api/v1/trips?vehicleId=${CAR}`, '/api/v1/trips'],
  odometer: [`/api/v1/odometer/${CAR}`],
};

const PATHS: Record<Area, (id: string) => string> = {
  trip: (id) => `/api/v1/trips/${id}`,
  odometer: (id) => `/api/v1/odometer/${id}`,
};

async function shownFlags(request: RequestFn, area: Area, id: string): Promise<Flags | null> {
  const listed = (await Promise.all(LISTS[area].map((path) => rowsOf(request, path))))
    .flat()
    .filter((row) => row.id === id);
  if (area === 'odometer') {
    const res = await request('GET', `/api/v1/odometer/entry/${id}`);
    if (res.status === 200) listed.push((await json<DataEnvelope<Row>>(res)).data);
  }
  if (listed.length === 0) return null;
  const [first, ...rest] = listed.map(pick);
  for (const other of rest) expect(other, `${id} flags agree across reads`).toEqual(first ?? {});
  return first ?? null;
}

async function checkEntry(request: RequestFn, area: Area, id: string): Promise<void> {
  const shown = await shownFlags(request, area, id);
  expect(typeof shown?.canEdit, `${id} carries canEdit`).toBe('boolean');
  expect(typeof shown?.canDelete, `${id} carries canDelete`).toBe('boolean');
  const edit = await request('PUT', PATHS[area](id), { note: 'checked' });
  expect(shown?.canEdit ?? false, `${id} canEdit`).toBe(edit.status < 300);
  if (edit.status < 300) {
    const after = (await json<DataEnvelope<Row>>(edit)).data;
    expect(pick(after), `${id} flags after the edit`).toEqual(shown ?? {});
  }
  const deletes = await request('DELETE', PATHS[area](id));
  expect(shown?.canDelete ?? false, `${id} canDelete`).toBe(deletes.status < 300);
}

describe('trip and odometer canEdit and canDelete match what the routes decide', () => {
  test.each(SETUPS.map((setup) => [setup.name, setup] as const))(
    'for %s',
    async (_name, setup) => {
      const member = await memberFor(setup);
      const request = member?.request ?? ctx.authed;
      const ids = await seedEntries(member?.id ?? null);
      for (const area of AREAS) {
        for (const id of ids[area]) await checkEntry(request, area, id);
      }
    },
    SETUP_TIMEOUT_MS
  );
});
