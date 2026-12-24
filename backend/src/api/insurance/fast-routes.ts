import type { Context } from 'hono';
import type { z } from 'zod';
import { repos } from '../../app-context';
import type { InsuranceClaim } from '../../db/schema';
import type { SplitConfig } from '../../db/types';
import { loadResolver, vehicleResources } from '../../permissions/grants';
import {
  insuranceClaimFromApi,
  insuranceClaimToApi,
  insuranceTermFromApi,
  minorUnitScale,
  splitConfigFromApi,
} from '../../utils/money';
import { knownTimeZoneOrNone } from '../../utils/validation';
import { deleteStoredPhotoObjects } from '../photos/photo-service';
import { currencyAtCheck } from '../settings/money-scale';
import { type LoadedPolicy, loadedPolicyAtCheck } from './access';
import type { updateClaimSchema } from './claims-validation';
import {
  applyPlan,
  deleteClaimInOneStatement,
  planned,
  snapshotGuard,
  updateClaimInOneStatement,
} from './fast-writes';
import { vehicleIdsForTerm } from './hooks';
import { insuranceOneStatement } from './one-statement';
import { ownerPolicyToApi } from './payload';
import {
  type ConfirmedRecalculation,
  premiumRecalculation,
  recalculationAuditRow,
  requireConfirmedPair,
} from './premium-recalculation';
import type { FullPolicy } from './read';
import { newTermSplit } from './term-pricing';
import {
  addTermSchema,
  createPolicySchema,
  type updatePolicySchema,
  updateTermSchema,
} from './validation';
import {
  planAddTerm,
  planCreate,
  planDeleteTerm,
  planUpdatePolicy,
  planUpdateTerm,
} from './write-plan';

const savingClientZone = { timeZone: knownTimeZoneOrNone };
export const createPolicyRequest = createPolicySchema.extend(savingClientZone);
export const addTermRequest = addTermSchema.safeExtend(savingClientZone);
export const updateTermRequest = updateTermSchema.safeExtend(savingClientZone);

export function withoutSplit<T extends { splitConfig?: SplitConfig }>(
  term: T,
  scale: number
): { term: Omit<T, 'splitConfig'>; split?: SplitConfig } {
  const { splitConfig, ...rest } = term;
  return { term: rest, split: splitConfig && splitConfigFromApi(splitConfig, scale) };
}

const policyJson = (
  c: Context,
  policy: FullPolicy,
  scale: number,
  message: string,
  status: 200 | 201
) => c.json({ success: true, data: ownerPolicyToApi(policy, scale), message }, status);

async function ownedSnapshot(c: Context, policyId: string): Promise<LoadedPolicy | null> {
  if (!insuranceOneStatement.applies()) return null;
  const loaded = await loadedPolicyAtCheck(c, policyId);
  return loaded.policy.userId === c.get('user').id ? loaded : null;
}

export async function createPolicyFast(
  c: Context,
  request: z.infer<typeof createPolicyRequest>
): Promise<Response | null> {
  const user = c.get('user');
  const currency = insuranceOneStatement.applies() ? currencyAtCheck(c, user.id) : null;
  if (!currency) return null;
  const scale = minorUnitScale(currency);
  const { timeZone, ...body } = request;
  const parts = body.terms.map((t) => withoutSplit(insuranceTermFromApi(t, scale), scale));
  const data = { ...body, terms: parts.map((part) => part.term) };
  const splits = parts.map(({ term, split }) => newTermSplit(term, split, scale, timeZone));
  const plan = planned(() =>
    planCreate({ data, userId: user.id, timeZone, splits, now: new Date() })
  );
  const policy = plan && (await applyPlan(plan, { userId: user.id, currency }, []));
  return policy ? policyJson(c, policy, scale, 'Insurance policy created successfully', 201) : null;
}

export async function addTermFast(
  c: Context,
  policyId: string,
  request: z.infer<typeof addTermRequest>
): Promise<Response | null> {
  const loaded = await ownedSnapshot(c, policyId);
  if (!loaded) return null;
  const { scale } = loaded;
  const userId = c.get('user').id;
  const { timeZone, ...body } = request;
  const { term, split } = withoutSplit(insuranceTermFromApi(body, scale), scale);
  const splitConfig = newTermSplit(term, split, scale, timeZone);
  const plan = planned(() =>
    planAddTerm(loaded.policy, { term, userId, timeZone, splitConfig, now: new Date() })
  );
  const policy = plan && (await applyPlan(plan, snapshotGuard(loaded, userId, true), loaded.items));
  return policy ? policyJson(c, policy, scale, 'Term added successfully', 201) : null;
}

export async function updateTermFast(
  c: Context,
  target: { policyId: string; termId: string },
  request: z.infer<typeof updateTermRequest>
): Promise<Response | null> {
  const loaded = await ownedSnapshot(c, target.policyId);
  if (!loaded) return null;
  const { scale } = loaded;
  const userId = c.get('user').id;
  const { timeZone, ...body } = request;
  const { term: updates, split } = withoutSplit(insuranceTermFromApi(body, scale), scale);
  const plan = planned(() =>
    planUpdateTerm(loaded.policy, {
      termId: target.termId,
      updates,
      split,
      userId,
      scale,
      timeZone,
      now: new Date(),
    })
  );
  const policy = plan && (await applyPlan(plan, snapshotGuard(loaded, userId, true), loaded.items));
  return policy ? policyJson(c, policy, scale, 'Term updated successfully', 200) : null;
}

export async function deleteTermFast(
  c: Context,
  target: { policyId: string; termId: string }
): Promise<Response | null> {
  const loaded = await ownedSnapshot(c, target.policyId);
  if (!loaded) return null;
  const userId = c.get('user').id;
  const plan = planned(() => planDeleteTerm(loaded.policy, target.termId, new Date()));
  const policy =
    plan && (await applyPlan(plan, snapshotGuard(loaded, userId, false), loaded.items));
  return policy ? policyJson(c, policy, loaded.scale, 'Term deleted successfully', 200) : null;
}

export async function updatePolicyFast(
  c: Context,
  policyId: string,
  data: z.infer<typeof updatePolicySchema>
): Promise<Response | null> {
  const loaded = await ownedSnapshot(c, policyId);
  if (!loaded) return null;
  const userId = c.get('user').id;
  const plan = planUpdatePolicy(loaded.policy, data, new Date());
  const policy = await applyPlan(plan, snapshotGuard(loaded, userId, false), loaded.items);
  return policy
    ? policyJson(c, policy, loaded.scale, 'Insurance policy updated successfully', 200)
    : null;
}

export async function deletePolicyFast(c: Context, policyId: string): Promise<Response | null> {
  if (!insuranceOneStatement.applies()) return null;
  const userId = c.get('user').id;
  const removed = await repos().insurancePolicies.deleteWithChildren(policyId, userId);
  if (!removed) return null;
  await deleteStoredPhotoObjects(removed.refs, userId, removed.providers);
  return c.json({ success: true, message: 'Insurance policy deleted successfully' });
}

export async function deleteClaimFast(
  c: Context,
  target: { policyId: string; claimId: string }
): Promise<Response | null> {
  if (!insuranceOneStatement.applies()) return null;
  const done = await deleteClaimInOneStatement(target.policyId, target.claimId, c.get('user').id);
  return done ? c.json({ success: true, message: 'Claim deleted successfully' }) : null;
}

export type ClaimRefs = { vehicleId?: string | null; termId?: string | null };

export interface ClaimRefPolicy {
  terms: { id: string }[];
  termVehicleCoverage: { termId: string; vehicleId: string }[];
}

export function claimRefsProblem(refs: ClaimRefs, policy: ClaimRefPolicy): string | null {
  return heldRefsProblem(refs, {
    termOnPolicy: policy.terms.some((t) => t.id === refs.termId),
    covered: policy.termVehicleCoverage.some(
      (tc) => tc.vehicleId === refs.vehicleId && (!refs.termId || tc.termId === refs.termId)
    ),
  });
}

export function heldRefsProblem(
  refs: ClaimRefs,
  held: { termOnPolicy: boolean; covered: boolean }
): string | null {
  if (refs.termId && !held.termOnPolicy) return 'That term is not on this policy';
  if (!refs.vehicleId || held.covered) return null;
  return refs.termId
    ? 'That term does not cover this vehicle'
    : 'This policy does not cover this vehicle';
}

export function mergedRefs(
  existing: InsuranceClaim,
  updates: z.infer<typeof updateClaimSchema>
): { refs: Required<ClaimRefs>; changed: boolean } {
  const carChanged =
    updates.vehicleId !== undefined && (updates.vehicleId ?? null) !== existing.vehicleId;
  const termChanged = updates.termId !== undefined && (updates.termId ?? null) !== existing.termId;
  return {
    refs: {
      vehicleId: updates.vehicleId !== undefined ? (updates.vehicleId ?? null) : existing.vehicleId,
      termId: updates.termId !== undefined ? (updates.termId ?? null) : existing.termId,
    },
    changed: carChanged || termChanged,
  };
}

export async function updateClaimFast(
  c: Context,
  target: { policyId: string; claimId: string },
  updates: z.infer<typeof updateClaimSchema>
): Promise<Response | null> {
  const loaded = await ownedSnapshot(c, target.policyId);
  const existing = loaded?.claims?.find((claim) => claim.id === target.claimId);
  if (!loaded || !existing) return null;
  const { refs, changed } = mergedRefs(existing, updates);
  if (changed && claimRefsProblem(refs, loaded.policy) !== null) return null;
  const claim = await updateClaimInOneStatement({
    loaded,
    existing,
    updates: insuranceClaimFromApi(updates, loaded.scale),
    checkCar: changed ? refs.vehicleId : null,
    userId: c.get('user').id,
  });
  if (!claim) return null;
  return c.json({
    success: true,
    data: insuranceClaimToApi(claim, loaded.scale),
    message: 'Claim updated successfully',
  });
}

export async function claimsAtCheckResponse(c: Context, policyId: string): Promise<Response> {
  const loaded = await loadedPolicyAtCheck(c, policyId);
  const claims = loaded.claims ?? [];
  const owned = loaded.policy.userId === c.get('user').id;
  const scoped = owned ? claims : await readableClaims(c, claims);
  return c.json({
    success: true,
    data: scoped.map((claim) => insuranceClaimToApi(claim, loaded.scale)),
    count: scoped.length,
  });
}

async function readableClaims(c: Context, claims: InsuranceClaim[]): Promise<InsuranceClaim[]> {
  const resolver = await loadResolver(
    c,
    vehicleResources(claims.flatMap((claim) => (claim.vehicleId === null ? [] : [claim.vehicleId])))
  );
  return claims.filter(
    (claim) =>
      claim.vehicleId !== null &&
      resolver.can('vehicle.insurance.read', { kind: 'vehicle', vehicleId: claim.vehicleId }).allow
  );
}

export async function recalculatePremiumFast(
  c: Context,
  target: { policyId: string; termId: string },
  confirmed: ConfirmedRecalculation
): Promise<Response | null> {
  const loaded = await ownedSnapshot(c, target.policyId);
  const term = loaded?.policy.terms.find((t) => t.id === target.termId);
  if (!loaded || !term) return null;
  const { scale } = loaded;
  const userId = c.get('user').id;
  const cars = vehicleIdsForTerm(loaded.policy.termVehicleCoverage, term.id);
  const pair = premiumRecalculation(term, term.premiumRows, cars, confirmed.timeZone);
  requireConfirmedPair(pair, confirmed, scale);
  const plan = planned(() =>
    planUpdateTerm(loaded.policy, {
      termId: term.id,
      updates: {},
      userId,
      scale,
      timeZone: confirmed.timeZone,
      now: new Date(),
      recalculate: true,
    })
  );
  if (!plan) return null;
  plan.changes.audit = recalculationAuditRow(userId, loaded.policy.id, term.id);
  const policy = await applyPlan(plan, snapshotGuard(loaded, userId, true), loaded.items);
  return policy ? policyJson(c, policy, scale, 'Premium recalculated', 200) : null;
}
