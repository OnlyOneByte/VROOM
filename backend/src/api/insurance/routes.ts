import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { repos } from '../../app-context';
import type { SplitConfig } from '../../db/types';
import { NotFoundError, ValidationError } from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, ownAccount, vehicleParam } from '../../permissions/authorize';
import {
  carAtCheck,
  loadResolver,
  requestResolver,
  vehicleResources,
} from '../../permissions/grants';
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
import { deleteWithPhotos } from '../photos/photo-service';
import { currencyAtCheck } from '../settings/money-scale';
import {
  fromPolicyOwner,
  fromPolicyOwnerWithBodyCar,
  fromPolicyOwnerWithClaim,
  fromPolicyReadersWithClaims,
  fromPolicySnapshotOwner,
  loadedPolicyAtCheck,
  policyAtCheck,
} from './access';
import { createClaimSchema, updateClaimSchema } from './claims-validation';
import {
  addTermFast,
  addTermRequest,
  claimsAtCheckResponse,
  createPolicyFast,
  createPolicyRequest,
  deleteClaimFast,
  deletePolicyFast,
  deleteTermFast,
  updateClaimFast,
  updatePolicyFast,
  updateTermFast,
  updateTermRequest,
  withoutSplit,
} from './fast-routes';
import {
  assertTermPremiumWithinCap,
  createTermExpenses,
  effectiveTermCost,
  insuranceWrite,
  removeTermExpenses,
  updateTermExpenses,
  vehicleIdsForTerm,
} from './hooks';
import { ownerPolicyToApi, sharedPolicyToApi } from './payload';
import { readPolicies } from './read';
import { confirmFromBefore, syncStructuredInsurance } from './structured-sync';
import { keptTermSplit, requestedTermSplit, storedTermPremium, type TermSplit } from './term-split';
import { updatePolicySchema } from './validation';

const routes = new Hono();

const ownScale = (c: Context) => repos().preferences.moneyScale(c.get('user').id);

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

type TermPricing = Pick<
  ReturnType<typeof termExpenseParams>,
  'totalCost' | 'monthlyCost' | 'startDate' | 'endDate'
>;

function samePricing(previous: TermPricing, next: TermPricing): boolean {
  return (
    previous.totalCost === next.totalCost &&
    (previous.monthlyCost ?? null) === (next.monthlyCost ?? null) &&
    previous.startDate.getTime() === next.startDate.getTime() &&
    previous.endDate.getTime() === next.endDate.getTime()
  );
}

function storedTotal(shares: Array<{ amount: number }>): number | undefined {
  return shares.length > 0 ? shares.reduce((sum, share) => sum + share.amount, 0) : undefined;
}

async function termBeforeUpdate(
  target: {
    policyId: string;
    termId: string;
    userId: string;
    scale: number;
    timeZone: string | undefined;
  },
  updates: {
    totalCost?: number | null;
    monthlyCost?: number | null;
    startDate?: Date;
    endDate?: Date;
    vehicleCoverage?: { vehicleIds: string[] };
  },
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
  const stored = await storedTermPremium(termId, userId);
  const previous = {
    ...termExpenseParams(existing, previousTerm, userId, timeZone),
    splitConfig: stored.split,
  };
  const next = {
    totalCost: (updates.totalCost === undefined ? previous.totalCost : updates.totalCost) ?? 0,
    monthlyCost: updates.monthlyCost === undefined ? previous.monthlyCost : updates.monthlyCost,
    startDate: updates.startDate ?? previous.startDate,
    endDate: updates.endDate ?? previous.endDate,
    timeZone,
  };
  const premium = samePricing(previous, next) ? storedTotal(stored.shares) : undefined;
  if (premium === undefined) assertTermPremiumWithinCap(next, scale);
  const vehicleIds = updates.vehicleCoverage?.vehicleIds ?? previous.vehicleIds;
  const total = premium ?? effectiveTermCost(next);
  const splitConfig = split
    ? requestedTermSplit(split, vehicleIds, total)
    : keptTermSplit(previous.splitConfig, vehicleIds, total);
  return { previous, splitConfig, premium };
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

async function validateClaimRefs(
  data: { vehicleId?: string | null; termId?: string | null },
  policy: Awaited<ReturnType<typeof policyAtCheck>>,
  userId: string,
  c: Context
): Promise<void> {
  const loaded = data.vehicleId ? carAtCheck(c, data.vehicleId)?.vehicle : undefined;
  if (data.vehicleId && loaded?.userId !== userId) {
    await requireVehicleOwner(data.vehicleId, userId);
  }
  if (loaded?.archivedAt != null) throw new ValidationError(ARCHIVED_CAR_MESSAGE);
  if (!data.vehicleId && !data.termId) return;
  if (data.termId && !policy?.terms.some((t) => t.id === data.termId)) {
    throw new ValidationError('That term is not on this policy');
  }
  if (!data.vehicleId) return;
  const covers = (policy?.termVehicleCoverage ?? []).some(
    (tc) => tc.vehicleId === data.vehicleId && (!data.termId || tc.termId === data.termId)
  );
  if (!covers) {
    throw new ValidationError(
      data.termId
        ? 'That term does not cover this vehicle'
        : 'This policy does not cover this vehicle'
    );
  }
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
    const { policies, scaleOf } = await readPolicies({ vehicleId });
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
  const fast = await createPolicyFast(c, c.req.valid('json'));
  if (fast) return fast;
  const user = c.get('user');
  const scale = await ownScale(c);
  const { timeZone, ...body } = c.req.valid('json');
  const parts = body.terms.map((t) => withoutSplit(insuranceTermFromApi(t, scale), scale));
  const data = { ...body, terms: parts.map((part) => part.term) };
  const splits = parts.map(({ term, split }) => {
    const priced = { ...term, totalCost: term.totalCost ?? 0, timeZone };
    assertTermPremiumWithinCap(priced, scale);
    return requestedTermSplit(split, term.vehicleCoverage.vehicleIds, effectiveTermCost(priced));
  });
  const policy = await insuranceWrite(user.id, scale, async () => {
    const created = await repos().insurancePolicies.create(data, user.id, timeZone);
    for (const [index, term] of created.terms.entries()) {
      await createTermExpenses({
        ...termExpenseParams(created, term, user.id, timeZone),
        splitConfig: splits[index],
      });
    }
    await syncStructuredInsurance(created);
    return created;
  });

  return c.json(
    {
      success: true,
      data: await ownPolicyResponse(policy.id, scale),
      message: 'Insurance policy created successfully',
    },
    201
  );
});

routes.get('/:id', zValidator('param', idParamSchema), authorize(fromPolicyOwner), async (c) => {
  const { id } = c.req.valid('param');
  const { policy, scale } = await loadedPolicyAtCheck(c, id);
  if (policy.userId !== c.get('user').id) throw new NotFoundError('Insurance policy');
  return c.json({ success: true, data: ownerPolicyToApi(policy, scale) });
});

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
    const scale = await ownScale(c);
    const { timeZone, ...body } = c.req.valid('json');
    const { term: termData, split } = withoutSplit(insuranceTermFromApi(body, scale), scale);
    const priced = { ...termData, totalCost: termData.totalCost ?? 0, timeZone };
    assertTermPremiumWithinCap(priced, scale);
    const splitConfig = requestedTermSplit(
      split,
      termData.vehicleCoverage.vehicleIds,
      effectiveTermCost(priced)
    );
    const policy = await insuranceWrite(user.id, scale, async () => {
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
      return added;
    });

    return c.json(
      {
        success: true,
        data: await ownPolicyResponse(policy.id, scale),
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
    const scale = await ownScale(c);
    const { timeZone, ...body } = c.req.valid('json');
    const { term: updates, split } = withoutSplit(insuranceTermFromApi(body, scale), scale);
    const policy = await insuranceWrite(user.id, scale, async (removedPhotos) => {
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
      return updated;
    });

    return c.json({
      success: true,
      data: await ownPolicyResponse(policy.id, scale),
      message: 'Term updated successfully',
    });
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
      const remaining = await repos().insurancePolicies.deleteTerm(id, termId, user.id);
      if (!remaining) throw new NotFoundError('Term');
      await removeTermExpenses(termId, user.id, removedPhotos);
      await syncStructuredInsurance(remaining);
      return remaining;
    });
    return c.json({
      success: true,
      data: await ownPolicyResponse(policy.id, await ownScale(c)),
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
    const fast = await claimsAtCheckResponse(c, id);
    if (fast) return fast;
    const policy = await repos().insurancePolicies.findById(id);
    if (!policy) throw new NotFoundError('Insurance policy');
    const claims = await repos().insuranceClaims.findByPolicyId(id);
    const resolver = await loadResolver(
      c,
      vehicleResources(claims.flatMap((cl) => (cl.vehicleId === null ? [] : [cl.vehicleId])))
    );
    const scoped =
      policy.userId === c.get('user').id
        ? claims
        : claims.filter(
            (cl) =>
              cl.vehicleId !== null &&
              resolver.can('vehicle.insurance.read', { kind: 'vehicle', vehicleId: cl.vehicleId })
                .allow
          );
    const scale = await repos().preferences.moneyScale(policy.userId);
    return c.json({
      success: true,
      data: scoped.map((cl) => insuranceClaimToApi(cl, scale)),
      count: scoped.length,
    });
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
      (await repos().preferences.writeAtScale(user.id, scale, () =>
        repos().insuranceClaims.create(id, values)
      ));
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
    const existing = await repos().insuranceClaims.findById(id, claimId);
    const carChanged =
      updates.vehicleId !== undefined && (updates.vehicleId ?? null) !== existing.vehicleId;
    const termChanged =
      updates.termId !== undefined && (updates.termId ?? null) !== existing.termId;
    if (carChanged || termChanged) {
      await validateClaimRefs(
        {
          vehicleId: updates.vehicleId !== undefined ? updates.vehicleId : existing.vehicleId,
          termId: updates.termId !== undefined ? updates.termId : existing.termId,
        },
        await policyAtCheck(c, id),
        user.id,
        c
      );
    }
    const scale = await ownScale(c);
    const claim = await repos().preferences.writeAtScale(user.id, scale, () =>
      repos().insuranceClaims.update(id, claimId, insuranceClaimFromApi(updates, scale))
    );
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
        await repos().insuranceClaims.findById(id, claimId);
        return [{ entityType: 'insurance_claim', entityIds: [claimId] }];
      },
      () => repos().insuranceClaims.delete(id, claimId)
    );
    return c.json({ success: true, message: 'Claim deleted successfully' });
  }
);

export { routes };
