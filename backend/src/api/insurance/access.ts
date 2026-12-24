import type { Context } from 'hono';
import { NotFoundError } from '../../errors';
import { bodyCarIds, deferrable, type ResourceOf } from '../../permissions/authorize';
import { loadResolver } from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import { type FullPolicy, readPolicies } from './read';

interface LoadedPolicy {
  policy: FullPolicy;
  scale: number;
  currency: string;
}

const loadedAtCheck = new WeakMap<Context, LoadedPolicy>();

async function loadPolicy(
  c: Context | undefined,
  policyId: string,
  ownerId?: string
): Promise<LoadedPolicy> {
  const cached = c ? loadedAtCheck.get(c) : undefined;
  const ownedOrAny = (userId: string) => ownerId === undefined || userId === ownerId;
  if (cached?.policy.id === policyId && ownedOrAny(cached.policy.userId)) return cached;
  const scope = ownerId === undefined ? { policyId } : { policyId, userId: ownerId };
  const { policies, scaleOf, currencyOf } = await readPolicies(scope);
  const policy = policies[0];
  if (!policy) throw new NotFoundError('Insurance policy');
  const loaded = { policy, scale: scaleOf(policy.userId), currency: currencyOf(policy.userId) };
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

export const fromPolicyOwner: ResourceOf = async (c) => {
  const { policy } = await loadPolicy(c, c.req.param('id') ?? '');
  return { kind: 'account', userId: policy.userId };
};

export const fromPolicyOwnerWithBodyCar: ResourceOf = deferrable(fromPolicyOwner, (c) =>
  bodyCarIds(c, 'vehicleId')
);

export async function policyAtCheck(c: Context, policyId: string): Promise<FullPolicy> {
  return (await loadPolicy(c, policyId)).policy;
}

export function loadedPolicyAtCheck(c: Context, policyId: string): Promise<LoadedPolicy> {
  return loadPolicy(c, policyId);
}

export const fromPolicyReaders: ResourceOf = async (c) => {
  const { policy } = await loadPolicy(c, c.req.param('id') ?? '');
  const vehicles = coveredVehicles(policy);
  const first = vehicles[0];
  if (policy.userId === c.get('user').id || !first) {
    return { kind: 'account', userId: policy.userId };
  }
  const resolver = await loadResolver(c, vehicles);
  return vehicles.find((resource) => resolver.can('vehicle.read', resource).allow) ?? first;
};

export const fromOwnPolicy: ResourceOf = deferrable(
  async (c) => {
    const { policy } = await loadPolicy(c, c.req.param('id') ?? '', c.get('user').id);
    return { kind: 'account', userId: policy.userId };
  },
  () => []
);
