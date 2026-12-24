import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { appContext, repos } from '../../app-context';
import { lockAll } from '../../db/row-locks';
import type { SplitConfig } from '../../db/types';
import { NotFoundError, ValidationError } from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, ownAccount, vehicleParam } from '../../permissions/authorize';
import { carAtCheck, requestResolver } from '../../permissions/grants';
import {
  insuranceClaimFromApi,
  insuranceClaimToApi,
  insuranceTermFromApi,
  minorUnitScale,
} from '../../utils/money';
import { validateInsuranceOwnership, zValidator } from '../../utils/validation';
import {
  ARCHIVED_CAR_MESSAGE,
  requireVehicleOwner,
  vehicleAccess,
} from '../../utils/vehicle-access';
import { recordAudit } from '../audit/audit-log';
import { deleteWithPhotos } from '../photos/photo-service';
import { currencyAtCheck, moneyScaleAtCheck } from '../settings/money-scale';
import {
  fromPolicyOwner,
  fromPolicyOwnerReading,
  fromPolicyOwnerWithBodyCar,
  fromPolicyOwnerWithClaim,
  fromPolicyReadersWithClaims,
  fromPolicySnapshotOwner,
  loadedPolicyAtCheck,
  policyAtCheck,
  withOwnPreferencesRow,
} from './access';
import { createClaimSchema, updateClaimSchema } from './claims-validation';
import {
  addTermFast,
  addTermRequest,
  type ClaimRefPolicy,
  type ClaimRefs,
  claimRefsProblem,
  claimsAtCheckResponse,
  createPolicyFast,
  createPolicyRequest,
  deleteClaimFast,
  deletePolicyFast,
  deleteTermFast,
  heldRefsProblem,
  mergedRefs,
  recalculatePremiumFast,
  updateClaimFast,
  updatePolicyFast,
  updateTermFast,
  updateTermRequest,
  withoutSplit,
} from './fast-routes';
import {
  createTermExpenses,
  insuranceWrite,
  removeTermExpenses,
  updateTermExpenses,
  vehicleIdsForTerm,
} from './hooks';
import { ownerPolicyToApi, sharedPolicyToApi } from './payload';
import { readPolicies } from './policy-reads';
import {
  type ConfirmedRecalculation,
  confirmedRepair,
  confirmRecalculationRequest,
  policyRecalculations,
  recalculationAudit,
  recalculationQuery,
  staleRecalculation,
} from './premium-recalculation';
import { confirmFromBefore, syncStructuredInsurance } from './structured-sync';
import { newTermSplit, type TermEditUpdates, termEditPricing } from './term-pricing';
import type { TermSplit } from './term-split';
import { updatePolicySchema } from './validation';
import { policyWriteLocks } from './write-statement';

const routes = new Hono();

const ownScale = (c: Context) => repos().preferences.moneyScale(c.get('user').id);
const pricingScale = (c: Context) => moneyScaleAtCheck(c, c.get('user').id);

function lockPolicyForWrite(
  ownerId: string,
  policyId: string,
  cars: readonly string[] = [],
  terms?: readonly string[]
): Promise<void> {
  return lockAll(appContext().asyncDb, policyWriteLocks(ownerId, policyId, cars, terms));
}

async function carsOnTerm(c: Context, policyId: string, termId: string): Promise<string[]> {
  return vehicleIdsForTerm((await policyAtCheck(c, policyId)).termVehicleCoverage, termId);
}

async function ownPolicyResponse(policyId: string, scale: number) {
  const { policies } = await readPolicies({ policyId });
  const policy = policies[0];
  if (!policy) throw new NotFoundError('Insurance policy');
  return ownerPolicyToApi(policy, scale);
}

function termExpenseParams(
  policy: { company: string; termVehicleCoverage: Array<{ termId: string; vehicleId: string }> },
  term: {
    id: string;
    totalCost: number | null;
    monthlyCost: number | null;
    startDate: Date;
    endDate: Date;
  },
  userId: string,
  timeZone: string | undefined
) {
  return {
    termId: term.id,
    vehicleIds: vehicleIdsForTerm(policy.termVehicleCoverage, term.id),
    totalCost: term.totalCost ?? 0,
    monthlyCost: term.monthlyCost,
    startDate: term.startDate,
    endDate: term.endDate,
    carrier: policy.company,
    userId,
    timeZone,
  };
}

async function termBeforeUpdate(
  target: {
    policyId: string;
    termId: string;
    userId: string;
    scale: number;
    timeZone: string | undefined;
  },
  updates: TermEditUpdates,
  split: SplitConfig | undefined
): Promise<{
  previous?: ReturnType<typeof termExpenseParams> & { splitConfig?: TermSplit };
  splitConfig?: TermSplit;
  premium?: number;
}> {
  const { policyId, termId, userId, scale, timeZone } = target;
  const existing = await repos().insurancePolicies.findById(policyId);
  const previousTerm = existing?.terms.find((t) => t.id === termId);
  if (!existing || !previousTerm) return {};
  const rows = await repos().expenses.findBySource('insurance_term', termId, userId);
  const params = termExpenseParams(existing, previousTerm, userId, timeZone);
  const pricing = termEditPricing(params, rows, { updates, split, scale, timeZone });
  return {
    previous: { ...params, splitConfig: pricing.storedSplit },
    splitConfig: pricing.splitConfig,
    premium: pricing.premium,
  };
}

const idParamSchema = z.object({
  id: z.string().min(1, 'Insurance policy ID is required'),
});

const termParamsSchema = z.object({
  id: z.string().min(1, 'Insurance policy ID is required'),
  termId: z.string().min(1, 'Term ID is required'),
});

const claimParamsSchema = z.object({
  id: z.string().min(1, 'Insurance policy ID is required'),
  claimId: z.string().min(1, 'Claim ID is required'),
});

function requireRefsOnPolicy(data: ClaimRefs, policy: ClaimRefPolicy): void {
  const problem = claimRefsProblem(data, policy);
  if (problem) throw new ValidationError(problem);
}

async function validateClaimRefs(
  data: ClaimRefs,
  policy: ClaimRefPolicy,
  userId: string,
  c: Context
): Promise<void> {
  const loaded = data.vehicleId ? carAtCheck(c, data.vehicleId)?.vehicle : undefined;
  if (data.vehicleId && loaded?.userId !== userId) {
    await requireVehicleOwner(data.vehicleId, userId);
  }
  if (loaded?.archivedAt != null) throw new ValidationError(ARCHIVED_CAR_MESSAGE);
  requireRefsOnPolicy(data, policy);
}

async function validateClaimRefsUnderLock(
  data: ClaimRefs,
  policyId: string,
  userId: string
): Promise<void> {
  const held = await repos().insuranceClaims.refsHeld(policyId, userId, data);
  if (data.vehicleId && !held.carOwned) throw new NotFoundError('Vehicle');
  if (held.carArchived) throw new ValidationError(ARCHIVED_CAR_MESSAGE);
  if (!held.policyOwned) throw new NotFoundError('Insurance policy');
  const problem = heldRefsProblem(data, held);
  if (problem) throw new ValidationError(problem);
}

const vehiclePoliciesParamSchema = z.object({
  vehicleId: z.string().min(1, 'Vehicle ID is required'),
});

routes.use('*', requireAuth);
routes.use('*', changeTracker);

routes.get('/', authorize(ownAccount), async (c) => {
  const user = c.get('user');
  const { policies, scaleOf } = await readPolicies({ userId: user.id });
  const scale = scaleOf(user.id);
  return c.json({
    success: true,
    data: policies.map((p) => ownerPolicyToApi(p, scale)),
    count: policies.length,
  });
});

routes.get(
  '/vehicles/:vehicleId/policies',
  zValidator('param', vehiclePoliciesParamSchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    const access = await vehicleAccess(c, vehicleId);
    const seesDetails = requestResolver(c).can('vehicle.insurance.read', {
      kind: 'vehicle',
      vehicleId,
    }).allow;
    const { policies, scaleOf } = await readPolicies({ vehicleId, userId: access.ownerId });
    const scale = scaleOf(access.ownerId);
    const data = policies.map((p) =>
      access.role === 'owner'
        ? ownerPolicyToApi(p, scale)
        : sharedPolicyToApi(p, vehicleId, seesDetails, scale)
    );
    return c.json({ success: true, data, count: data.length });
  }
);

routes.post('/', zValidator('json', createPolicyRequest), authorize(ownAccount), async (c) => {
  await withOwnPreferencesRow(c);
  const fast = await createPolicyFast(c, c.req.valid('json'));
  if (fast) return fast;
  const user = c.get('user');
  const scale = await pricingScale(c);
  const { timeZone, ...body } = c.req.valid('json');
  const parts = body.terms.map((t) => withoutSplit(insuranceTermFromApi(t, scale), scale));
  const data = { ...body, terms: parts.map((part) => part.term) };
  const splits = parts.map(({ term, split }) => newTermSplit(term, split, scale, timeZone));
  const policy = await insuranceWrite(user.id, scale, async () => {
    const created = await repos().insurancePolicies.create(data, user.id, timeZone);
    for (const [index, term] of created.terms.entries()) {
      await createTermExpenses({
        ...termExpenseParams(created, term, user.id, timeZone),
        splitConfig: splits[index],
      });
    }
    await syncStructuredInsurance(created);
    return ownPolicyResponse(created.id, scale);
  });

  return c.json(
    {
      success: true,
      data: policy,
      message: 'Insurance policy created successfully',
    },
    201
  );
});

routes.get(
  '/:id',
  zValidator('param', idParamSchema),
  authorize(fromPolicyOwnerReading),
  async (c) => {
    const { id } = c.req.valid('param');
    const { policy, scale } = await loadedPolicyAtCheck(c, id);
    if (policy.userId !== c.get('user').id) throw new NotFoundError('Insurance policy');
    return c.json({ success: true, data: ownerPolicyToApi(policy, scale) });
  }
);

routes.post(
  '/:id/coverages/confirm',
  zValidator('param', idParamSchema),
  authorize(fromPolicyOwner),
  async (c) => {
    const { id } = c.req.valid('param');
    const { policy, scale } = await loadedPolicyAtCheck(c, id);
    if (policy.userId !== c.get('user').id) throw new NotFoundError('Insurance policy');
    const confirmed = await confirmFromBefore(policy);
    return c.json({ success: true, data: ownerPolicyToApi(confirmed, scale) });
  }
);

routes.put(
  '/:id',
  zValidator('param', idParamSchema),
  zValidator('json', updatePolicySchema),
  authorize(fromPolicySnapshotOwner),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');
    const fast = await updatePolicyFast(c, id, c.req.valid('json'));
    if (fast) return fast;
    await validateInsuranceOwnership(id, user.id);
    const data = c.req.valid('json');
    const policy = await repos().insurancePolicies.update(id, data, user.id);
    return c.json({
      success: true,
      data: await ownPolicyResponse(policy.id, await ownScale(c)),
      message: 'Insurance policy updated successfully',
    });
  }
);

routes.delete('/:id', zValidator('param', idParamSchema), authorize(fromPolicyOwner), async (c) => {
  const user = c.get('user');
  const { id } = c.req.valid('param');
  const fast = await deletePolicyFast(c, id);
  if (fast) return fast;
  await validateInsuranceOwnership(id, user.id);

  let termIds: string[] = [];

  // Photos have no FK, so they must be removed before the policy cascade orphans them.
  await deleteWithPhotos(
    user.id,
    async () => {
      await lockPolicyForWrite(user.id, id);
      termIds = ((await repos().insurancePolicies.findById(id))?.terms ?? []).map((t) => t.id);
      return [
        { entityType: 'insurance_policy', entityIds: [id] },
        {
          entityType: 'insurance_claim',
          entityIds: (await repos().insuranceClaims.findByPolicyId(id)).map((claim) => claim.id),
        },
        {
          entityType: 'expense',
          entityIds: (
            await Promise.all(
              termIds.map((termId) =>
                repos().expenses.findBySource('insurance_term', termId, user.id)
              )
            )
          )
            .flat()
            .map((expense) => expense.id),
        },
      ];
    },
    async () => {
      await repos().insurancePolicies.delete(id, user.id);
      for (const termId of termIds) {
        await repos().expenses.deleteBySource('insurance_term', termId, user.id);
      }
    }
  );
  return c.json({ success: true, message: 'Insurance policy deleted successfully' });
});

routes.post(
  '/:id/terms',
  zValidator('param', idParamSchema),
  zValidator('json', addTermRequest),
  authorize(fromPolicySnapshotOwner),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');
    const fast = await addTermFast(c, id, c.req.valid('json'));
    if (fast) return fast;
    await validateInsuranceOwnership(id, user.id);
    const scale = await pricingScale(c);
    const { timeZone, ...body } = c.req.valid('json');
    const { term: termData, split } = withoutSplit(insuranceTermFromApi(body, scale), scale);
    const splitConfig = newTermSplit(termData, split, scale, timeZone);
    const policy = await insuranceWrite(user.id, scale, async () => {
      await lockPolicyForWrite(user.id, id, termData.vehicleCoverage.vehicleIds);
      const added = await repos().insurancePolicies.addTerm(id, termData, user.id, timeZone);
      await createTermExpenses({
        termId: added.newTermId,
        vehicleIds: vehicleIdsForTerm(added.termVehicleCoverage, added.newTermId),
        totalCost: termData.totalCost ?? 0,
        monthlyCost: termData.monthlyCost,
        startDate: termData.startDate,
        endDate: termData.endDate,
        carrier: added.company,
        userId: user.id,
        splitConfig,
        timeZone,
      });
      await syncStructuredInsurance(added);
      return ownPolicyResponse(added.id, scale);
    });

    return c.json(
      {
        success: true,
        data: policy,
        message: 'Term added successfully',
      },
      201
    );
  }
);

routes.put(
  '/:id/terms/:termId',
  zValidator('param', termParamsSchema),
  zValidator('json', updateTermRequest),
  authorize(fromPolicySnapshotOwner),
  async (c) => {
    const user = c.get('user');
    const { id, termId } = c.req.valid('param');
    const fast = await updateTermFast(c, { policyId: id, termId }, c.req.valid('json'));
    if (fast) return fast;
    await validateInsuranceOwnership(id, user.id);
    const scale = await pricingScale(c);
    const { timeZone, ...body } = c.req.valid('json');
    const { term: updates, split } = withoutSplit(insuranceTermFromApi(body, scale), scale);
    const coveredCars = await carsOnTerm(c, id, termId);
    const policy = await insuranceWrite(user.id, scale, async (removedPhotos) => {
      await lockPolicyForWrite(user.id, id, [
        ...coveredCars,
        ...(updates.vehicleCoverage?.vehicleIds ?? []),
      ]);
      const { previous, splitConfig, premium } = await termBeforeUpdate(
        { policyId: id, termId, userId: user.id, scale, timeZone },
        updates,
        split
      );
      const updated = await repos().insurancePolicies.updateTerm(
        id,
        termId,
        updates,
        user.id,
        premium === undefined ? timeZone : undefined
      );
      const updatedTerm = updated.terms.find((t) => t.id === termId);
      if (updatedTerm) {
        await updateTermExpenses(
          { ...termExpenseParams(updated, updatedTerm, user.id, timeZone), splitConfig, premium },
          previous,
          removedPhotos
        );
      }
      await syncStructuredInsurance(updated);
      return ownPolicyResponse(updated.id, scale);
    });

    return c.json({
      success: true,
      data: policy,
      message: 'Term updated successfully',
    });
  }
);

async function recalculatePremium(
  c: Context,
  target: { policyId: string; termId: string },
  confirmed: ConfirmedRecalculation
) {
  const user = c.get('user');
  const { policyId, termId } = target;
  await validateInsuranceOwnership(policyId, user.id);
  const scale = await pricingScale(c);
  const lockedCars = await carsOnTerm(c, policyId, termId);
  return insuranceWrite(user.id, scale, async () => {
    await lockPolicyForWrite(user.id, policyId, lockedCars, [termId]);
    const policy = (await readPolicies({ policyId })).policies[0];
    if (!policy || policy.userId !== user.id) throw new NotFoundError('Insurance policy');
    const repair = confirmedRepair(policy, termId, confirmed, scale);
    if (repair.shares.some((share) => !lockedCars.includes(share.vehicleId))) {
      throw staleRecalculation();
    }
    const term = policy.terms.find((t) => t.id === termId);
    await repos().insurancePolicies.repriceTermPremium(
      { policy: policy.updatedAt, term: term?.updatedAt ?? null },
      { policyId, ownerId: user.id },
      repair,
      staleRecalculation
    );
    await recordAudit(appContext().asyncDb, recalculationAudit(user.id, policyId, termId));
    return ownPolicyResponse(policyId, scale);
  });
}

routes.get(
  '/:id/premium-recalculations',
  zValidator('param', idParamSchema),
  zValidator('query', recalculationQuery),
  authorize(fromPolicyOwnerReading),
  async (c) => {
    const { id } = c.req.valid('param');
    const { timeZone } = c.req.valid('query');
    const { policy, scale } = await loadedPolicyAtCheck(c, id);
    if (policy.userId !== c.get('user').id) throw new NotFoundError('Insurance policy');
    return c.json({ success: true, data: policyRecalculations(policy, scale, timeZone) });
  }
);

routes.post(
  '/:id/terms/:termId/premium-recalculation',
  zValidator('param', termParamsSchema),
  zValidator('json', confirmRecalculationRequest),
  authorize(fromPolicySnapshotOwner),
  async (c) => {
    const target = c.req.valid('param');
    const confirmed = c.req.valid('json');
    const fast = await recalculatePremiumFast(
      c,
      { policyId: target.id, termId: target.termId },
      confirmed
    );
    if (fast) return fast;
    const policy = await recalculatePremium(
      c,
      { policyId: target.id, termId: target.termId },
      confirmed
    );
    return c.json({ success: true, data: policy, message: 'Premium recalculated' });
  }
);

routes.delete(
  '/:id/terms/:termId',
  zValidator('param', termParamsSchema),
  authorize(fromPolicySnapshotOwner),
  async (c) => {
    const user = c.get('user');
    const { id, termId } = c.req.valid('param');
    const fast = await deleteTermFast(c, { policyId: id, termId });
    if (fast) return fast;
    await validateInsuranceOwnership(id, user.id);

    // Premium expenses link to terms by text, not FK, so they must be deleted explicitly.
    const policy = await insuranceWrite(user.id, undefined, async (removedPhotos) => {
      await lockPolicyForWrite(user.id, id, [], [termId]);
      const remaining = await repos().insurancePolicies.deleteTerm(id, termId, user.id);
      if (!remaining) throw new NotFoundError('Term');
      await removeTermExpenses(termId, user.id, removedPhotos);
      await syncStructuredInsurance(remaining);
      return ownPolicyResponse(remaining.id, await ownScale(c));
    });
    return c.json({
      success: true,
      data: policy,
      message: 'Term deleted successfully',
    });
  }
);

routes.get(
  '/:id/claims',
  zValidator('param', idParamSchema),
  authorize(fromPolicyReadersWithClaims),
  async (c) => {
    const { id } = c.req.valid('param');
    return claimsAtCheckResponse(c, id);
  }
);

routes.post(
  '/:id/claims',
  zValidator('param', idParamSchema),
  zValidator('json', createClaimSchema),
  authorize(fromPolicyOwnerWithBodyCar),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');
    const policy = await policyAtCheck(c, id);
    if (policy.userId !== user.id) throw new NotFoundError('Insurance policy');
    const data = c.req.valid('json');
    await validateClaimRefs(data, policy, user.id, c);
    const currency = currencyAtCheck(c, user.id);
    const scale = currency ? minorUnitScale(currency) : await ownScale(c);
    const values = insuranceClaimFromApi(data, scale);
    const claim =
      (currency &&
        (await repos().insuranceClaims.createIfCurrency(id, values, user.id, currency))) ||
      (await repos().preferences.writeAtScale(user.id, scale, async () => {
        await lockPolicyForWrite(user.id, id, values.vehicleId ? [values.vehicleId] : []);
        await validateClaimRefsUnderLock(data, id, user.id);
        return repos().insuranceClaims.create(id, values);
      }));
    return c.json(
      {
        success: true,
        data: insuranceClaimToApi(claim, scale),
        message: 'Claim filed successfully',
      },
      201
    );
  }
);

routes.put(
  '/:id/claims/:claimId',
  zValidator('param', claimParamsSchema),
  zValidator('json', updateClaimSchema),
  authorize(fromPolicyOwnerWithClaim),
  async (c) => {
    const user = c.get('user');
    const { id, claimId } = c.req.valid('param');
    const fast = await updateClaimFast(c, { policyId: id, claimId }, c.req.valid('json'));
    if (fast) return fast;
    await validateInsuranceOwnership(id, user.id);
    const updates = c.req.valid('json');
    const scale = await pricingScale(c);
    const claim = await repos().preferences.writeAtScale(user.id, scale, async () => {
      await lockPolicyForWrite(user.id, id, updates.vehicleId ? [updates.vehicleId] : []);
      const { refs, changed } = mergedRefs(
        await repos().insuranceClaims.findById(id, claimId),
        updates
      );
      if (changed) await validateClaimRefsUnderLock(refs, id, user.id);
      return repos().insuranceClaims.update(id, claimId, insuranceClaimFromApi(updates, scale));
    });
    return c.json({
      success: true,
      data: insuranceClaimToApi(claim, await ownScale(c)),
      message: 'Claim updated successfully',
    });
  }
);

routes.delete(
  '/:id/claims/:claimId',
  zValidator('param', claimParamsSchema),
  authorize(fromPolicyOwner),
  async (c) => {
    const user = c.get('user');
    const { id, claimId } = c.req.valid('param');
    const fast = await deleteClaimFast(c, { policyId: id, claimId });
    if (fast) return fast;
    await validateInsuranceOwnership(id, user.id);
    await deleteWithPhotos(
      user.id,
      async () => {
        await lockPolicyForWrite(user.id, id);
        await repos().insuranceClaims.findById(id, claimId);
        return [{ entityType: 'insurance_claim', entityIds: [claimId] }];
      },
      () => repos().insuranceClaims.delete(id, claimId)
    );
    return c.json({ success: true, message: 'Claim deleted successfully' });
  }
);

export { routes };
