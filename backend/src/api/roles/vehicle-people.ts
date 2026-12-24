import type { Context } from 'hono';
import { appContext } from '../../app-context';
import type { AppHandle } from '../../db/handle';
import { enforce } from '../../permissions/authorize';
import { memberAccessFromRows, requestResolver } from '../../permissions/grants';
import { PERMISSION_REGISTRY } from '../../permissions/registry';
import type { Resource } from '../../permissions/resolve';
import * as repo from './repository';

const VEHICLE_PERMISSIONS = PERMISSION_REGISTRY.list.filter((d) => d.scope === 'vehicle');

export async function vehiclePeople(c: Context) {
  const vehicle = { kind: 'vehicle' as const, vehicleId: c.req.param('id') ?? '' };
  const caller = requestResolver(c);
  enforce(caller.can('vehicle.share.read', vehicle), 'Vehicle');
  const detailed = caller.can('vehicle.share.manage', vehicle).allow;
  const callerId = c.get('user').id;
  const people = await peopleOn(appContext().asyncDb, vehicle, detailed, callerId);
  return c.json({ success: true, data: people });
}

async function peopleRows(db: AppHandle, vehicleId: string, withAccess: boolean) {
  const rows = await repo.peopleRowsOn(db, vehicleId, withAccess);
  const of = (k: string) => rows.filter((row) => row.k === k);
  const rank = (value: string | null) => Number(value);
  const ownerId = of('owner_id')[0]?.a ?? null;
  const ordered = [...of('owner'), ...of('member').sort((x, y) => rank(x.c) - rank(y.c))];
  const seen = new Set<string>();
  const persons = ordered.flatMap((row) => {
    const id = String(row.a);
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ id, displayName: row.b }];
  });
  const builtIn = new Map(of('built_in').map((row) => [String(row.a), row.b === '1']));
  const roleRows = of('role')
    .sort((x, y) => rank(x.e) - rank(y.e))
    .map((row) => ({
      userId: String(row.a),
      id: String(row.b),
      key: row.c,
      name: String(row.d),
      builtIn: builtIn.get(String(row.b)) ?? false,
    }));
  const overrideRows = of('override')
    .sort((x, y) => rank(x.d) - rank(y.d))
    .map((row) => ({
      userId: String(row.a),
      permission: String(row.b),
      effect: row.c as 'allow' | 'deny',
    }));
  return { ownerId, persons, roleRows, overrideRows, rows };
}

async function peopleOn(
  db: AppHandle,
  vehicle: Resource & { kind: 'vehicle' },
  detailed: boolean,
  callerId: string
) {
  const { vehicleId } = vehicle;
  const { ownerId, persons, roleRows, overrideRows, rows } = await peopleRows(
    db,
    vehicleId,
    detailed
  );
  const owner = ownerId ? { id: ownerId } : undefined;
  const personIds = persons.map((person) => person.id);
  const rolesOf = (userId: string) =>
    roleRows.filter((row) => row.userId === userId).map(({ userId: _userId, ...role }) => role);
  const people = [];
  if (!detailed) {
    for (const person of persons) {
      people.push({
        displayName: person.displayName,
        owner: person.id === owner?.id,
        you: person.id === callerId,
        roles: rolesOf(person.id).map(({ name }) => ({ name })),
      });
    }
    return people;
  }
  const { resolvers } = await memberAccessFromRows(rows, personIds, [vehicleId]);
  for (const person of persons) {
    const owned = person.id === owner?.id;
    const heldRoles = rolesOf(person.id);
    const resolver = resolvers.get(person.id);
    if (!resolver) continue;
    const overrides = overrideRows
      .filter((row) => row.userId === person.id)
      .map(({ permission, effect }) => ({ permission, effect }));
    people.push({
      userId: person.id,
      displayName: person.displayName,
      owner: owned,
      you: person.id === callerId,
      roles: heldRoles,
      overrides,
      permissions: VEHICLE_PERMISSIONS.flatMap(({ id }) => {
        const decision = resolver.can(id, vehicle);
        return decision.allow
          ? [{ permission: id, via: decision.via, roleIds: decision.roleIds }]
          : [];
      }),
    });
  }
  return people;
}
