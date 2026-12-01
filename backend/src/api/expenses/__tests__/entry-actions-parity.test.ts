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

const CAR = 'parity-car';
const OTHER = 'parity-other';

type Level = 'viewer' | 'editor' | 'co_owner';
type Override = { permission: string; effect: 'allow' | 'deny'; cars?: string[] };
type Flags = { canEdit?: boolean; canDelete?: boolean };
type Row = Flags & { id: string };

interface Setup {
  name: string;
  level?: Level;
  otherLevel?: Level;
  overrides?: Override[];
  demo?: boolean;
}

const FINANCIAL_READS = ['vehicle.financing.read', 'vehicle.insurance.read'];
const FINANCIAL_WRITES = ['vehicle.financing.write', 'vehicle.insurance.write'];
const allow = (...permissions: string[]): Override[] =>
  permissions.map((permission) => ({ permission, effect: 'allow' }));

const SETUPS: Setup[] = [
  { name: 'the owner' },
  { name: 'the owner on a demo account', demo: true },
  { name: 'a viewer', level: 'viewer' },
  { name: 'an editor', level: 'editor' },
  { name: 'a co-owner', level: 'co_owner' },
  {
    name: 'an editor blocked from deleting',
    level: 'editor',
    overrides: [{ permission: 'vehicle.expense.delete', effect: 'deny' }],
  },
  {
    name: 'a viewer allowed to delete their own',
    level: 'viewer',
    overrides: allow('vehicle.expense.delete_own'),
  },
  {
    name: 'a viewer allowed to edit but not delete',
    level: 'viewer',
    overrides: allow('vehicle.expense.write'),
  },
  {
    name: 'an editor blocked from editing',
    level: 'editor',
    overrides: [{ permission: 'vehicle.expense.write', effect: 'deny' }],
  },
  {
    name: 'an editor who sees loan and insurance details',
    level: 'editor',
    overrides: allow(...FINANCIAL_READS),
  },
  {
    name: 'an editor who may change loan and insurance details',
    level: 'editor',
    overrides: allow(...FINANCIAL_READS, ...FINANCIAL_WRITES),
  },
  {
    name: 'an editor who cannot see the second car of a split',
    level: 'editor',
    overrides: [{ permission: 'vehicle.read', effect: 'deny', cars: [OTHER] }],
  },
  {
    name: 'an editor on one car and a viewer on the other, who may change loan and insurance on the first',
    level: 'editor',
    otherLevel: 'viewer',
    overrides: [
      ...allow(...FINANCIAL_READS),
      ...FINANCIAL_WRITES.map((permission) => ({
        permission,
        effect: 'allow' as const,
        cars: [CAR],
      })),
    ],
  },
];

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  await seedCar(ctx, OTHER);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

let overrideCounter = 0;

async function memberFor(setup: Setup): Promise<Invitee | null> {
  if (setup.demo) {
    const { assignServerRole } = await import('../../../permissions/grants');
    const { appContext } = await import('../../../app-context');
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'demo');
  }
  if (!setup.level) return null;
  const member = await createInvitee(ctx, 'parity');
  await shareCar(ctx, CAR, member, setup.level);
  await shareCar(ctx, OTHER, member, setup.otherLevel ?? setup.level);
  for (const override of setup.overrides ?? []) {
    for (const car of override.cars ?? [CAR, OTHER]) {
      await ctx.sql.run(
        "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, ?, 'vehicle', ?, ?, ?)",
        [`po-parity-${++overrideCounter}`, member.id, car, override.permission, override.effect]
      );
    }
  }
  return member;
}

async function insertExpense(
  id: string,
  vehicleId: string,
  options: {
    category?: string;
    createdBy?: string | null;
    groupId?: string;
    sourceType?: string;
  }
): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, missed_fillup, created_by, group_id, group_total, split_method, source_type, source_id)
     VALUES (?, ?, ?, ?, 1700000000, 5000, FALSE, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      vehicleId,
      ctx.user.id,
      options.category ?? 'maintenance',
      options.createdBy ?? null,
      options.groupId ?? null,
      options.groupId ? 10000 : null,
      options.groupId ? 'even' : null,
      options.sourceType ?? null,
      options.sourceType ? `${options.sourceType}-source` : null,
    ]
  );
}

async function seedEntries(authorId: string | null) {
  const singles = [
    { id: 'owner-plain', createdBy: null },
    { id: 'member-plain', createdBy: authorId },
    { id: 'owner-financial', createdBy: null, category: 'financial' },
    { id: 'member-financial', createdBy: authorId, category: 'financial' },
    { id: 'owner-financing', createdBy: null, sourceType: 'financing' },
    { id: 'owner-insurance', createdBy: null, sourceType: 'insurance_term' },
  ];
  for (const entry of singles) await insertExpense(entry.id, CAR, entry);
  const groups = [
    { id: 'owner-split', createdBy: null },
    { id: 'member-split', createdBy: authorId },
    { id: 'insurance-split', createdBy: null, sourceType: 'insurance_term' },
    { id: 'financial-split', createdBy: null, category: 'financial' },
  ];
  for (const group of groups) {
    for (const car of [CAR, OTHER]) {
      await insertExpense(`${group.id}-${car}`, car, {
        ...group,
        groupId: group.id,
      });
    }
  }
  return {
    singles: singles.map((s) => s.id),
    groups: groups.map((g) => ({ id: g.id, insurance: g.sourceType === 'insurance_term' })),
  };
}

async function rowsOf(request: RequestFn, path: string): Promise<Row[]> {
  const res = await request('GET', path);
  return res.status === 200 ? (await json<DataEnvelope<Row[]>>(res)).data : [];
}

async function flagsOf(request: RequestFn, path: string): Promise<Flags | null> {
  const res = await request('GET', path);
  if (res.status !== 200) return null;
  return flagsIn((await json<DataEnvelope<Shown>>(res)).data);
}

type Shown = Row | { siblings: (Row & { vehicleId?: string })[] };

function flagsIn(data: Shown): Flags {
  const row =
    'siblings' in data
      ? data.siblings.find((leg) => leg.id.endsWith(`-${CAR}`) || leg.vehicleId === CAR)
      : data;
  return { canEdit: row?.canEdit, canDelete: row?.canDelete };
}

const seen: { setup: string; action: 'edit' | 'delete'; allowed: boolean }[] = [];

const pick = ({ canEdit, canDelete }: Flags): Flags => ({ canEdit, canDelete });

async function decided(
  setup: string,
  request: RequestFn,
  method: 'PUT' | 'DELETE',
  path: string,
  body?: unknown
): Promise<{ allowed: boolean; flags?: Flags }> {
  const res = await request(method, path, body);
  const allowed = res.status < 300;
  seen.push({ setup, action: method === 'PUT' ? 'edit' : 'delete', allowed });
  const data = allowed ? (await json<{ data?: Shown }>(res)).data : undefined;
  return { allowed, flags: data ? flagsIn(data) : undefined };
}

interface Check {
  setup: string;
  request: RequestFn;
  owner: boolean;
  listed: (id: string) => Row[];
  cookie: string;
  memberId: string | null;
  photoWrite: boolean;
  photoDelete: boolean;
}

const photoOutcomes = new Set<string>();

async function uploadStatus(cookie: string, entity: string): Promise<number> {
  const form = new FormData();
  form.append('photo', new File([new Uint8Array([1, 2, 3])], 'r.jpg', { type: 'image/jpeg' }));
  const res = await ctx.app.request(`/api/v1/photos/${entity}`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' },
    body: form,
  });
  return res.status;
}

const passed = (status: number) => status !== 403 && status !== 404;

async function passesUploadGate(cookie: string, entity: string): Promise<boolean> {
  return passed(await uploadStatus(cookie, entity));
}

let photoCounter = 0;

async function deleteStatus(check: Check, entityType: string, entityId: string): Promise<number> {
  const photoId = `parity-photo-${++photoCounter}`;
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size, created_by)
     VALUES (?, ?, ?, ?, 'r.jpg', 'image/jpeg', 3, ?)`,
    [photoId, ctx.user.id, entityType, entityId, check.memberId]
  );
  const res = await check.request('DELETE', `/api/v1/photos/${entityType}/${entityId}/${photoId}`);
  return res.status;
}

async function deletesPhoto(check: Check, entityType: string, entityId: string): Promise<boolean> {
  return (await deleteStatus(check, entityType, entityId)) < 300;
}

function photoVerdict(status: number, allowed: boolean): string {
  if (allowed) return passed(status) ? 'allowed' : `refused with ${status}`;
  return `${status}`;
}

async function checkPhotos(check: Check, id: string, shown: Flags | null): Promise<void> {
  const canEdit = shown?.canEdit ?? false;
  const visible = (await check.request('GET', `/api/v1/expenses/${id}`)).status === 200;
  const refused = visible ? '403' : '404';
  const upload = canEdit && check.photoWrite;
  photoOutcomes.add(`${check.photoWrite}:${upload}`);
  photoOutcomes.add(`refused ${refused}`);
  const uploaded = await uploadStatus(check.cookie, `expense/${id}`);
  expect(photoVerdict(uploaded, upload), `${id} photo upload`).toBe(upload ? 'allowed' : refused);
  const remove = canEdit && check.photoDelete;
  photoOutcomes.add(`delete ${check.photoDelete}:${remove}`);
  const removed = await deleteStatus(check, 'expense', id);
  expect(removed < 300 ? 'allowed' : `${removed}`, `${id} photo delete`).toBe(
    remove ? 'allowed' : refused
  );
}

async function checkSingle(check: Check, id: string): Promise<void> {
  const { setup, request, listed } = check;
  const shown = await flagsOf(request, `/api/v1/expenses/${id}`);
  for (const row of listed(id)) expect(pick(row), `${id} in a list`).toEqual(shown ?? {});
  await checkPhotos(check, id, shown);
  const path = `/api/v1/expenses/${id}`;
  const edit = await decided(setup, request, 'PUT', path, { description: 'checked' });
  expect(shown?.canEdit ?? false, `${id} canEdit`).toBe(edit.allowed);
  if (edit.allowed) expect(edit.flags, `${id} flags after the edit`).toEqual(shown ?? {});
  const deletes = await decided(setup, request, 'DELETE', path);
  expect(shown?.canDelete ?? false, `${id} canDelete`).toBe(deletes.allowed);
}

async function checkGroup(
  check: Check,
  { id, insurance }: { id: string; insurance: boolean }
): Promise<void> {
  const { setup, request, owner, listed } = check;
  const path = `/api/v1/expenses/split/${id}`;
  const shown = await flagsOf(request, path);
  await checkPhotos(check, `${id}-${CAR}`, shown);
  const legs = listed(`${id}-${CAR}`);
  const flagged = legs.filter((row) => row.canDelete !== undefined);
  if (owner) expect(flagged.length, `${id}: the owner's legs carry flags in every list`).toBe(2);
  for (const row of flagged) expect(pick(row), `${id} leg in a list`).toEqual(shown ?? {});
  const edit = insurance
    ? await decided(setup, request, 'PUT', `/api/v1/expenses/${id}-${CAR}`, {
        description: 'checked',
      })
    : await decided(setup, request, 'PUT', path, {
        splitConfig: { method: 'even', vehicleIds: [CAR, OTHER] },
        totalAmount: 100,
      });
  expect(shown?.canEdit ?? false, `${id} canEdit`).toBe(edit.allowed);
  if (edit.allowed && !insurance) {
    expect(edit.flags, `${id} flags after the split edit`).toEqual(shown ?? {});
  }
  const deletes = await decided(setup, request, 'DELETE', path);
  expect(shown?.canDelete ?? false, `${id} canDelete`).toBe(deletes.allowed);
}

async function checkCreate({ setup, request }: Check): Promise<void> {
  const res = await request('POST', '/api/v1/expenses', {
    vehicleId: CAR,
    category: 'maintenance',
    expenseAmount: 12,
    date: '2024-02-01T00:00:00.000Z',
  });
  if (res.status !== 201) return;
  const created = (await json<DataEnvelope<Row>>(res)).data;
  const shown = await flagsOf(request, `/api/v1/expenses/${created.id}`);
  expect(pick(created), `${setup}: flags on a new expense`).toEqual(shown ?? {});

  const split = await request('POST', '/api/v1/expenses/split', {
    splitConfig: { method: 'even', vehicleIds: [CAR, OTHER] },
    totalAmount: 40,
    category: 'maintenance',
    date: '2024-02-02T00:00:00.000Z',
  });
  if (split.status !== 201) return;
  const made = (await json<DataEnvelope<{ groupId: string; siblings: Row[] }>>(split)).data;
  const splitShown = await flagsOf(request, `/api/v1/expenses/split/${made.groupId}`);
  expect(flagsIn(made), `${setup}: flags on a new split`).toEqual(splitShown ?? {});
}

async function listsFor(request: RequestFn, member: Invitee | null) {
  const paths = [`/api/v1/expenses?vehicleId=${CAR}`, ...(member ? [] : ['/api/v1/expenses'])];
  const lists = await Promise.all(paths.map((path) => rowsOf(request, path)));
  return (id: string) => lists.flatMap((rows) => rows.filter((row) => row.id === id));
}

describe('canEdit and canDelete match what the routes decide', () => {
  test.each(SETUPS.map((setup) => [setup.name, setup] as const))(
    'for %s',
    async (_name, setup) => {
      const member = await memberFor(setup);
      const request = member?.request ?? ctx.authed;
      const { singles, groups } = await seedEntries(member?.id ?? null);
      const listed = await listsFor(request, member);
      const base = {
        setup: setup.name,
        request,
        owner: member === null,
        listed,
        cookie: member?.cookie ?? ctx.cookie,
        memberId: member?.id ?? null,
      };
      const check: Check = {
        ...base,
        photoWrite: await passesUploadGate(base.cookie, `vehicle/${CAR}`),
        photoDelete: await deletesPhoto(
          { ...base, photoWrite: false, photoDelete: false },
          'vehicle',
          CAR
        ),
      };
      for (const id of singles) await checkSingle(check, id);
      for (const group of groups) await checkGroup(check, group);
      await checkCreate(check);
    },
    SETUP_TIMEOUT_MS
  );

  test("a member's split leg in a car's list carries no flags, since the list has not loaded the other car", async () => {
    const member = await memberFor({ name: 'editor', level: 'editor' });
    if (!member) throw new Error('no member');
    await seedEntries(member.id);
    const rows = await rowsOf(member.request, `/api/v1/expenses?vehicleId=${CAR}`);
    const leg = rows.find((row) => row.id === `owner-split-${CAR}`);
    expect(leg).toBeDefined();
    expect('canDelete' in (leg ?? {})).toBe(false);
    expect(rows.find((row) => row.id === 'owner-plain')?.canEdit).toBe(true);
  });

  test('the matrix covers both answers for both actions, and the owner may do everything', () => {
    for (const action of ['edit', 'delete'] as const) {
      const outcomes = new Set(seen.filter((s) => s.action === action).map((s) => s.allowed));
      expect([...outcomes].sort(), action).toEqual([false, true]);
    }
    const owner = seen.filter((s) => s.setup === 'the owner');
    const demo = seen.filter((s) => s.setup === 'the owner on a demo account');
    expect(demo.length).toBe(20);
    expect(demo.some((s) => s.allowed)).toBe(false);
    expect(owner.length).toBe(20);
    expect(owner.every((s) => s.allowed)).toBe(true);
    expect(
      [...photoOutcomes].sort(),
      'photo uploads are refused for lack of canEdit alone in some setup'
    ).toEqual([
      'delete false:false',
      'delete true:false',
      'delete true:true',
      'false:false',
      'refused 403',
      'refused 404',
      'true:false',
      'true:true',
    ]);
  });
});
