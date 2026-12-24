import type { Context } from 'hono';
import { appContext } from '../../app-context';
import { dbCapabilities } from '../../db/dialect/active';
import { type InsuranceClaim, userPreferences } from '../../db/schema';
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
  currency: string;
  items: Item[];
  claims?: InsuranceClaim[];
  fingerprint?: string;
}

const loadedAtCheck = new WeakMap<Context, LoadedPolicy>();

async function loadPolicy(
  c: Context | undefined,
  policyId: string,
  options: PolicyReadOptions = {},
  ownerId?: string
): Promise<LoadedPolicy> {
  const cached = c ? loadedAtCheck.get(c) : undefined;
  const ownedOrAny = (userId: string) => ownerId === undefined || userId === ownerId;
  if (cached?.policy.id === policyId && ownedOrAny(cached.policy.userId)) return cached;
  const scope = ownerId === undefined ? { policyId } : { policyId, userId: ownerId };
  const { policies, scaleOf, currencyOf, items, claims, fingerprint } = await readPolicies(
    scope,
    options
  );
  const policy = policies[0];
  if (!policy) throw new NotFoundError('Insurance policy');
  const loaded = {
    policy,
    scale: scaleOf(policy.userId),
    currency: currencyOf(policy.userId),
    items,
    claims,
    fingerprint,
  };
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

const writerPreferences = (c: Context): PolicyReadOptions =>
  dbCapabilities().rowLocks ? { ensurePreferencesOf: c.get('user').id } : {};

const ownerOf = async (c: Context, options: PolicyReadOptions): Promise<Resource> => {
  const { policy } = await loadPolicy(c, c.req.param('id') ?? '', options);
  return { kind: 'account', userId: policy.userId };
};

const writerOf = (c: Context, options: PolicyReadOptions): Promise<Resource> =>
  ownerOf(c, { ...options, ...writerPreferences(c) });

const bodyCar = (c: Context) => bodyCarIds(c, 'vehicleId');

export const fromPolicyOwnerReading: ResourceOf = deferrable((c) => ownerOf(c, {}), bodyCar);

export const fromPolicyOwner: ResourceOf = deferrable((c) => writerOf(c, {}), bodyCar);

export const fromPolicySnapshotOwner: ResourceOf = deferrable(
  (c) => writerOf(c, { fingerprint: insuranceOneStatement.applies() }),
  bodyCar
);

const oneClaim = (c: Context): PolicyReadOptions =>
  insuranceOneStatement.applies() ? { claims: { claimId: c.req.param('claimId') ?? '' } } : {};

export const fromPolicyOwnerWithClaim: ResourceOf = deferrable(
  (c) => writerOf(c, oneClaim(c)),
  bodyCar
);

export const fromPolicyOwnerWithBodyCar: ResourceOf = fromPolicyOwner;

export async function policyAtCheck(c: Context, policyId: string): Promise<FullPolicy> {
  return (await loadPolicy(c, policyId)).policy;
}

export function loadedPolicyAtCheck(c: Context, policyId: string): Promise<LoadedPolicy> {
  return loadPolicy(c, policyId);
}

export async function withOwnPreferencesRow(c: Context): Promise<void> {
  if (!dbCapabilities().rowLocks || preferencesAtCheck(c)) return;
  await appContext()
    .asyncDb.insert(userPreferences)
    .values({ userId: c.get('user').id })
    .onConflictDoNothing();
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

export const fromOwnPolicy: ResourceOf = deferrable(
  async (c) => {
    const { policy } = await loadPolicy(
      c,
      c.req.param('id') ?? '',
      writerPreferences(c),
      c.get('user').id
    );
    return { kind: 'account', userId: policy.userId };
  },
  () => []
);
