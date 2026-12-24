import type { Context } from 'hono';
import { repos } from '../../app-context';
import { dbCapabilities } from '../../db/dialect/active';
import type { InsuranceClaim } from '../../db/schema';
import { NotFoundError } from '../../errors';
import { preferencesAtCheck } from '../../middleware/auth';
import { bodyCarIds, deferrable, type ResourceOf } from '../../permissions/authorize';
import { loadResolver, vehicleResources } from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import { insuranceOneStatement } from './one-statement';
import { type PolicyReadOptions, readPolicies } from './policy-reads';
import type { FullPolicy, Item } from './read';

export interface LoadedPolicy {
  policy: FullPolicy;
  scale: number;
  items: Item[];
  claims?: InsuranceClaim[];
  fingerprint?: string;
}

const loadedAtCheck = new WeakMap<Context, LoadedPolicy>();

async function loadPolicy(
  c: Context | undefined,
  policyId: string,
  options: PolicyReadOptions = {}
): Promise<LoadedPolicy> {
  const cached = c ? loadedAtCheck.get(c) : undefined;
  if (cached?.policy.id === policyId) return cached;
  const { policies, scaleOf, items, claims, fingerprint } = await readPolicies(
    { policyId },
    options
  );
  const policy = policies[0];
  if (!policy) throw new NotFoundError('Insurance policy');
  const loaded = { policy, scale: scaleOf(policy.userId), items, claims, fingerprint };
  if (c) loadedAtCheck.set(c, loaded);
  return loaded;
}

function coveredVehicles(policy: { vehicleIds: string[] }): Resource[] {
  return policy.vehicleIds.map((vehicleId) => ({ kind: 'vehicle', vehicleId }));
}

export async function policyDocumentResources(
  c: Context,
  policyId: string
): Promise<Resource | Resource[]> {
  const { policy } = await loadPolicy(c, policyId);
  const owner: Resource = { kind: 'account', userId: policy.userId };
  if (c.req.method !== 'GET' || policy.userId === c.get('user').id) return owner;
  const vehicles = coveredVehicles(policy);
  return vehicles.length > 0 ? vehicles : owner;
}

const writesInOneStatement = (c: Context) =>
  c.req.method !== 'GET' && insuranceOneStatement.applies();

const ownerOf = async (c: Context, options: PolicyReadOptions): Promise<Resource> => {
  const { policy } = await loadPolicy(c, c.req.param('id') ?? '', options);
  return { kind: 'account', userId: policy.userId };
};

const bodyCar = (c: Context) => bodyCarIds(c, 'vehicleId');

export const fromPolicyOwner: ResourceOf = deferrable((c) => ownerOf(c, {}), bodyCar);

export const fromPolicySnapshotOwner: ResourceOf = deferrable(
  (c) => ownerOf(c, { fingerprint: writesInOneStatement(c) }),
  bodyCar
);

const oneClaim = (c: Context): PolicyReadOptions =>
  writesInOneStatement(c) ? { claims: { claimId: c.req.param('claimId') ?? '' } } : {};

export const fromPolicyOwnerWithClaim: ResourceOf = deferrable(
  (c) => ownerOf(c, oneClaim(c)),
  bodyCar
);

export const fromPolicyOwnerWithBodyCar: ResourceOf = fromPolicyOwner;

export async function policyAtCheck(c: Context, policyId: string): Promise<FullPolicy> {
  return (await loadPolicy(c, policyId)).policy;
}

export function loadedPolicyAtCheck(c: Context, policyId: string): Promise<LoadedPolicy> {
  return loadPolicy(c, policyId);
}

async function preferencesRowKnown(c: Context, userId: string, policyId?: string) {
  const preferences = preferencesAtCheck(c);
  if (preferences !== undefined) return preferences !== null;
  if (!policyId) return false;
  const { items } = await loadPolicy(c, policyId);
  return items.some((item) => item.kind === 'cur' && item.row.userId === userId);
}

export async function withOwnPreferencesRow(c: Context, policyId?: string): Promise<void> {
  if (!dbCapabilities().rowLocks) return;
  const userId = c.get('user').id;
  if (await preferencesRowKnown(c, userId, policyId)) return;
  await repos().preferences.getOrCreate(userId);
}

const readersOf = async (c: Context, options: PolicyReadOptions): Promise<Resource> => {
  const { policy, claims = [] } = await loadPolicy(c, c.req.param('id') ?? '', options);
  const vehicles = coveredVehicles(policy);
  const first = vehicles[0];
  if (policy.userId === c.get('user').id || !first) {
    return { kind: 'account', userId: policy.userId };
  }
  const claimCars = vehicleResources(claims.flatMap((claim) => claim.vehicleId ?? []));
  const resolver = await loadResolver(c, [...vehicles, ...claimCars]);
  return vehicles.find((resource) => resolver.can('vehicle.read', resource).allow) ?? first;
};

export const fromPolicyReadersWithClaims: ResourceOf = (c) => readersOf(c, { claims: {} });
