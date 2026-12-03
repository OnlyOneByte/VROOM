import { createMongoAbility, type MongoAbility, type RawRuleOf } from '@casl/ability';
import { type PackRule, packRules } from '@casl/ability/extra';
import { DEMO_USER_ID } from '../api/auth/demo-account';
import { ScopeNotLoadedError } from '../errors';
import { PERMISSION_REGISTRY } from './registry';
import { ROLE_REACH } from './roles';
import { type PermissionScope, parsePermissionId } from './vocabulary';

export interface Actor {
  userId: string;
  disabled: boolean;
  demo?: boolean;
}

export function isDemoActor(actor: Actor): boolean {
  return actor.demo === true || actor.userId === DEMO_USER_ID;
}

export type Resource =
  | { kind: 'server' }
  | { kind: 'account'; userId: string }
  | { kind: 'vehicle'; vehicleId: string; entryCreatedBy?: string | null };

export type DenyReason = 'not_found' | 'forbidden' | 'denied_override' | 'disabled';

export type Decision =
  | { allow: true; via: 'owner' | 'override' | 'role'; roleIds: string[] }
  | { allow: false; reason: DenyReason };

export interface HeldRole {
  id: string;
  permissions: readonly string[];
  builtInDemo?: boolean;
}

export interface HeldOverride {
  permission: string;
  effect: 'allow' | 'deny';
}

export interface ScopeGrants {
  roles: readonly HeldRole[];
  overrides: readonly HeldOverride[];
}

export interface VehicleFacts {
  ownerId?: string;
  owner: boolean;
  member: boolean;
  demoGarage: boolean;
  archived?: boolean;
  grants: ScopeGrants;
}

export interface GrantSource {
  serverGrants(userId: string): ScopeGrants;
  vehicleFacts(userId: string, vehicleId: string): VehicleFacts | null;
}

type RuleReason = 'owner' | 'role' | 'override' | 'denied_override';
type Ability = MongoAbility<[string, 'all']>;
type Rule = RawRuleOf<Ability>;

type ScopeState =
  | { kind: 'hidden' }
  | { kind: 'owner'; rules: Rule[]; allowed: ReadonlySet<string> }
  | { kind: 'rules'; rules: Rule[]; ability: Ability; roles: readonly HeldRole[] };

function transitiveClosure(edges: (id: string) => readonly string[], start: string): Set<string> {
  const seen = new Set<string>([start]);
  const queue = [start];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    for (const next of edges(id)) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

const IMPLIED_BY = new Map<string, string[]>();
for (const descriptor of PERMISSION_REGISTRY.list) {
  for (const target of descriptor.implies) {
    IMPLIED_BY.set(target, [...(IMPLIED_BY.get(target) ?? []), descriptor.id]);
  }
}

export function withImplied(permission: string): Set<string> {
  return transitiveClosure((id) => PERMISSION_REGISTRY.get(id)?.implies ?? [], permission);
}

export function targets(permission: string): Set<string> {
  return transitiveClosure((id) => IMPLIED_BY.get(id) ?? [], permission);
}

function usable(permission: string, reach: readonly PermissionScope[]): boolean {
  const descriptor = PERMISSION_REGISTRY.get(permission);
  return Boolean(descriptor?.grantable && reach.includes(descriptor.scope));
}

function rule(action: string, reason: RuleReason, inverted = false): Rule {
  return inverted
    ? { action, subject: 'all', inverted, reason }
    : { action, subject: 'all', reason };
}

export function buildRules(grants: ScopeGrants, reach: readonly PermissionScope[]): Rule[] {
  const expand = (permission: string) =>
    PERMISSION_REGISTRY.get(permission)?.grantable
      ? [...withImplied(permission)].filter((p) => usable(p, reach))
      : [];
  const roleRules = grants.roles.flatMap((role) =>
    role.permissions.flatMap(expand).map((p) => rule(p, 'role'))
  );
  const allowRules = grants.overrides
    .filter((o) => o.effect === 'allow')
    .flatMap((o) => expand(o.permission).map((p) => rule(p, 'override')));
  const denyRules = grants.overrides
    .filter((o) => o.effect === 'deny' && PERMISSION_REGISTRY.has(o.permission))
    .flatMap((o) => [...denyTargets(o.permission)].map((p) => rule(p, 'denied_override', true)));
  const unique = new Map<string, Rule>();
  for (const r of [...roleRules, ...allowRules, ...denyRules]) {
    unique.set(`${r.reason}:${r.action}`, r);
  }
  return [...unique.values()];
}

const OWNER_RULES: Rule[] = PERMISSION_REGISTRY.list
  .filter((d) => d.scope === 'vehicle')
  .map((d) => rule(d.id, 'owner'));

const ARCHIVED_READ_ACTIONS = new Set<string>(['read', 'read_own']);

function allowedOnArchived(permission: string): boolean {
  const action = parsePermissionId(permission)?.action;
  return action !== undefined && ARCHIVED_READ_ACTIONS.has(action);
}

const ARCHIVED_OWNER_EXTRAS = new Set([
  'vehicle.archive',
  'vehicle.delete',
  'vehicle.share.manage',
]);

const ARCHIVED_OWNER_RULES: Rule[] = OWNER_RULES.filter(
  (r) => allowedOnArchived(String(r.action)) || ARCHIVED_OWNER_EXTRAS.has(String(r.action))
);

function ownerState(rules: Rule[]): Extract<ScopeState, { kind: 'owner' }> {
  return { kind: 'owner', rules, allowed: new Set(rules.map((r) => String(r.action))) };
}

const OWNER_STATE = ownerState(OWNER_RULES);
const ARCHIVED_OWNER_STATE = ownerState(ARCHIVED_OWNER_RULES);

function archivedRules(rules: Rule[]): Rule[] {
  return rules.filter((r) => r.inverted || allowedOnArchived(String(r.action)));
}

const OWN_ACCOUNT_RULES: Rule[] = PERMISSION_REGISTRY.list
  .filter((d) => d.scope === 'vehicle' && d.grantable)
  .map((d) => rule(d.id, 'owner'));

const DEMO_OWN_ACCOUNT_RULES: Rule[] = OWN_ACCOUNT_RULES.filter(
  (r) => parsePermissionId(String(r.action))?.action === 'read'
);

function denyTargets(permission: string): Set<string> {
  const own = ownDeleteOf(permission);
  return own ? new Set([...targets(permission), ...targets(own)]) : targets(permission);
}

function servesResource(permission: string, resource: Resource): boolean {
  const scope = PERMISSION_REGISTRY.get(permission)?.scope;
  if (!scope) return false;
  if (resource.kind === 'account') return true;
  return resource.kind === 'vehicle' ? scope === 'vehicle' : scope !== 'vehicle';
}

function isOwnVehicleData(permission: string, resource: Resource): boolean {
  const descriptor = PERMISSION_REGISTRY.get(permission);
  return resource.kind === 'account' && descriptor?.scope === 'vehicle' && descriptor.grantable;
}

function ownVehicleDataFor(actor: Actor, permission: string, resource: Resource): boolean {
  if (!isOwnVehicleData(permission, resource)) return false;
  return !isDemoActor(actor) || parsePermissionId(permission)?.action === 'read';
}

function ownDeleteOf(permission: string): string | null {
  if (parsePermissionId(permission)?.action !== 'delete') return null;
  const own = `${permission}_own`;
  return PERMISSION_REGISTRY.has(own) ? own : null;
}

function rulesState(rules: Rule[], roles: readonly HeldRole[]): ScopeState {
  return { kind: 'rules', rules, ability: createMongoAbility<Ability>(rules), roles };
}

function ownerOrMemberState(facts: VehicleFacts): ScopeState | null {
  if (facts.owner) return facts.archived ? ARCHIVED_OWNER_STATE : OWNER_STATE;
  if (!facts.member) return null;
  const rules = buildRules(facts.grants, ROLE_REACH.vehicle);
  return rulesState(facts.archived ? archivedRules(rules) : rules, facts.grants.roles);
}

function ownerDecision(
  state: Extract<ScopeState, { kind: 'owner' }>,
  permission: string
): Decision {
  return state.allowed.has(permission)
    ? { allow: true, via: 'owner', roleIds: [] }
    : { allow: false, reason: 'forbidden' };
}

function evaluate(state: Extract<ScopeState, { kind: 'rules' }>, permission: string): Decision {
  const relevant = state.ability.relevantRuleFor(permission, 'all');
  if (!relevant) return { allow: false, reason: 'forbidden' };
  if (relevant.inverted) return { allow: false, reason: 'denied_override' };
  if (relevant.reason === 'override') return { allow: true, via: 'override', roleIds: [] };
  const roleIds = state.roles
    .filter((role) => role.permissions.some((p) => withImplied(p).has(permission)))
    .map((role) => role.id);
  return { allow: true, via: 'role', roleIds };
}

function evaluateEntry(
  state: Extract<ScopeState, { kind: 'rules' }>,
  permission: string,
  entryCreatedBy: string | null | undefined,
  actorId: string
): Decision {
  const ownEntry = entryCreatedBy === actorId;
  if (permission.endsWith('.delete_own') && entryCreatedBy != null && !ownEntry) {
    return { allow: false, reason: 'forbidden' };
  }
  const decision = evaluate(state, permission);
  const own = ownEntry ? ownDeleteOf(permission) : null;
  if (decision.allow || !own) return decision;
  const ownDecision = evaluate(state, own);
  return ownDecision.allow ? ownDecision : decision;
}

export interface Resolver {
  can(permission: string, resource: Resource): Decision;
  rulesFor(resource: Resource): Rule[];
  packedRulesFor(resource: Resource): PackRule<Rule>[];
}

export function createResolver(actor: Actor, source: GrantSource): Resolver {
  const states = new Map<string, ScopeState>();

  const demo = isDemoActor(actor);

  const serverState = (): ScopeState => {
    const held = source.serverGrants(actor.userId);
    const grants = demo
      ? { roles: held.roles.filter((role) => role.builtInDemo), overrides: [] }
      : held;
    return rulesState(buildRules(grants, ROLE_REACH.server), grants.roles);
  };

  const vehicleState = (vehicleId: string): ScopeState => {
    const facts = source.vehicleFacts(actor.userId, vehicleId);
    if (!facts) return { kind: 'hidden' };
    const direct = demo ? null : ownerOrMemberState(facts);
    if (direct) return direct;
    const demoRoles =
      facts.demoGarage || facts.owner
        ? source.serverGrants(actor.userId).roles.filter((role) => role.builtInDemo)
        : [];
    if (demoRoles.length === 0) return { kind: 'hidden' };
    const demoReads = demoRoles.map((role) => ({
      ...role,
      permissions: role.permissions.filter((p) => parsePermissionId(p)?.action === 'read'),
    }));
    return rulesState(
      buildRules({ roles: demoReads, overrides: [] }, ROLE_REACH.vehicle),
      demoReads
    );
  };

  const stateFor = (resource: Resource): ScopeState => {
    if (resource.kind === 'account' && resource.userId !== actor.userId) return { kind: 'hidden' };
    const key = resource.kind === 'vehicle' ? `vehicle:${resource.vehicleId}` : 'server';
    let state = states.get(key);
    if (!state) {
      state = resource.kind === 'vehicle' ? vehicleState(resource.vehicleId) : serverState();
      states.set(key, state);
    }
    return state;
  };

  const can = (permission: string, resource: Resource): Decision => {
    if (!servesResource(permission, resource)) return { allow: false, reason: 'forbidden' };
    if (actor.disabled) return { allow: false, reason: 'disabled' };
    const state = stateFor(resource);
    if (state.kind === 'hidden') return { allow: false, reason: 'not_found' };
    if (state.kind === 'owner') return ownerDecision(state, permission);
    if (ownVehicleDataFor(actor, permission, resource)) {
      return { allow: true, via: 'owner', roleIds: [] };
    }
    if (!PERMISSION_REGISTRY.get(permission)?.grantable) {
      return { allow: false, reason: 'forbidden' };
    }
    const entryCreatedBy = resource.kind === 'vehicle' ? resource.entryCreatedBy : undefined;
    return evaluateEntry(state, permission, entryCreatedBy, actor.userId);
  };

  const rulesFor = (resource: Resource): Rule[] => {
    if (actor.disabled) return [];
    const state = stateFor(resource);
    if (state.kind === 'hidden') return [];
    if (resource.kind !== 'account') return state.rules;
    return [...state.rules, ...(demo ? DEMO_OWN_ACCOUNT_RULES : OWN_ACCOUNT_RULES)];
  };

  return { can, rulesFor, packedRulesFor: (resource) => packRules(rulesFor(resource)) };
}

export interface AsyncGrantSource {
  serverGrants(userId: string): Promise<ScopeGrants>;
  vehiclesFacts(
    userId: string,
    vehicleIds: readonly string[]
  ): Promise<ReadonlyMap<string, VehicleFacts | null>>;
  snapshot?(userId: string, vehicleIds: readonly string[]): Promise<GrantSnapshot>;
}

export interface GrantSnapshot {
  server: ScopeGrants;
  vehicles: ReadonlyMap<string, VehicleFacts | null>;
}

export interface LoadingResolver extends Resolver {
  load(resources: readonly Resource[]): Promise<void>;
  ownerOf(vehicleId: string): string | null;
  archivedOf(vehicleId: string): boolean;
}

export function createLoadingResolver(actor: Actor, source: AsyncGrantSource): LoadingResolver {
  let server: ScopeGrants | undefined;
  const vehicles = new Map<string, VehicleFacts | null>();
  const resolver = createResolver(actor, {
    serverGrants: () => {
      if (!server) throw new ScopeNotLoadedError('server');
      return server;
    },
    vehicleFacts: (_userId, vehicleId) => {
      if (!vehicles.has(vehicleId)) throw new ScopeNotLoadedError(`vehicle ${vehicleId}`);
      return vehicles.get(vehicleId) ?? null;
    },
  });
  const byParts = async (
    userId: string,
    vehicleIds: readonly string[]
  ): Promise<GrantSnapshot> => ({
    server: server ?? (await source.serverGrants(userId)),
    vehicles: vehicleIds.length ? await source.vehiclesFacts(userId, vehicleIds) : new Map(),
  });
  const fetchGrants = (userId: string, vehicleIds: readonly string[]) =>
    source.snapshot ? source.snapshot(userId, vehicleIds) : byParts(userId, vehicleIds);
  const load = async (resources: readonly Resource[]): Promise<void> => {
    const missing = new Set<string>();
    for (const resource of resources) {
      if (resource.kind === 'vehicle' && !vehicles.has(resource.vehicleId)) {
        missing.add(resource.vehicleId);
      }
    }
    if (server && missing.size === 0) return;
    const loaded = await fetchGrants(actor.userId, [...missing]);
    server ??= loaded.server;
    keep(missing, loaded.vehicles);
  };
  const keep = (asked: Set<string>, loaded: ReadonlyMap<string, VehicleFacts | null>) => {
    for (const vehicleId of asked) vehicles.set(vehicleId, loaded.get(vehicleId) ?? null);
    for (const [vehicleId, facts] of loaded) {
      if (!vehicles.has(vehicleId)) vehicles.set(vehicleId, facts);
    }
  };
  const ownerOf = (vehicleId: string): string | null => {
    if (!vehicles.has(vehicleId)) throw new ScopeNotLoadedError(`vehicle ${vehicleId}`);
    return vehicles.get(vehicleId)?.ownerId ?? null;
  };
  const archivedOf = (vehicleId: string): boolean => vehicles.get(vehicleId)?.archived === true;
  return { ...resolver, load, ownerOf, archivedOf };
}
