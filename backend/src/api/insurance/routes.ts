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
  insuranceTermToApi,
  minorUnitScale,
  splitConfigFromApi,
  splitConfigToApi,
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
  fromPolicyReaders,
  policyAtCheck,
} from './access';
import { createClaimSchema, updateClaimSchema } from './claims-validation';
import {
  assertTermPremiumWithinCap,
  createTermExpenses,
  effectiveTermCost,
  insuranceWrite,
  removeTermExpenses,
  updateTermExpenses,
  vehicleIdsForTerm,
} from './hooks';
import { syncStructuredInsurance } from './structured-sync';
import {
  keptTermSplit,
  requestedTermSplit,
  storedTermPremium,
  storedTermSplit,
  type TermSplit,
} from './term-split';
import {
  addTermSchema,
  createPolicySchema,
  updatePolicySchema,
  updateTermSchema,
} from './validation';

const routes = new Hono();

const STRUCTURED_POLICY_FIELDS = [
  'policyNumber',
  'agentName',
  'agentPhone',
  'agentEmail',
  'claimsPhone',
  'roadsidePhone',
  'portalUrl',
  'renewalReminder',
] as const;
const STRUCTURED_TERM_FIELDS = [
  'status',
  'cancelledOn',
  'premiumTotal',
  'paymentPlan',
  'firstDueDate',
  'feesTotal',
  'refundTotal',
  'policyNumberOverride',
  'coverageNotes',
] as const;

function without<T extends Record<string, unknown>>(row: T, fields: readonly string[]): T {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !fields.includes(key))) as T;
}

function policyToApi<T extends Record<string, unknown>>(policy: T, scale: number): T {
  const terms = policy.terms;
  const legacy = without(policy, STRUCTURED_POLICY_FIELDS);
  if (!Array.isArray(terms)) return legacy;
  return {
    ...legacy,
    terms: terms.map((t) =>
      without(insuranceTermToApi(t as Record<string, unknown>, scale), STRUCTURED_TERM_FIELDS)
    ),
  };
}

const ownScale = (c: Context) => repos().preferences.moneyScale(c.get('user').id);

async function withPremiumSplits<T extends { terms: Array<{ id: string }> }>(
  policy: T,
  userId: string,
  scale: number
): Promise<T> {
  const terms = await Promise.all(
    policy.terms.map(async (term) => {
      const { split, shares } = await storedTermPremium(term.id, userId);
      return {
        ...term,
        premiumSplit: split ? splitConfigToApi(split, scale) : null,
        premiumShares: shares.map((s) => ({ ...s, amount: s.amount / scale })),
      };
    })
  );
  return { ...policy, terms };
}

async function ownPolicyToApi<T extends { terms: Array<{ id: string }> }>(
  policy: T,
  userId: string,
  scale: number
): Promise<T> {
  return policyToApi(await withPremiumSplits(policy, userId, scale), scale);
}

function withoutSplit<T extends { splitConfig?: SplitConfig }>(
  term: T,
  scale: number
): { term: Omit<T, 'splitConfig'>; split?: SplitConfig } {
  const { splitConfig, ...rest } = term;
  return { term: rest, split: splitConfig && splitConfigFromApi(splitConfig, scale) };
}

interface SharedPolicyInput {
  id: string;
  userId?: string;
  company: string;
  isActive: boolean;
  createdAt: Date | null;
  updatedAt: Date | null;
  terms: Array<{ id: string; policyId: string; startDate: Date; endDate: Date }>;
  termVehicleCoverage: Array<{ termId: string; vehicleId: string }>;
  vehicleIds: string[];
}

function sharedPolicyView<T extends SharedPolicyInput>(
  policy: T,
  vehicleId: string,
  seesDetails: boolean
) {
  const coveredTermIds = new Set(
    policy.termVehicleCoverage.filter((c) => c.vehicleId === vehicleId).map((c) => c.termId)
  );
  const terms = policy.terms.filter((t) => coveredTermIds.has(t.id));
  const termVehicleCoverage = policy.termVehicleCoverage.filter((c) => c.vehicleId === vehicleId);
  const vehicleIds = policy.vehicleIds.filter((v) => v === vehicleId);
  if (seesDetails) {
    const { userId: _userId, ...shared } = policy;
    return { ...shared, terms, termVehicleCoverage, vehicleIds };
  }
  return {
    id: policy.id,
    company: policy.company,
    isActive: policy.isActive,
    createdAt: policy.createdAt,
    updatedAt: policy.updatedAt,
    terms: terms.map((t) => ({
      id: t.id,
      policyId: t.policyId,
      startDate: t.startDate,
      endDate: t.endDate,
    })),
    termVehicleCoverage,
    vehicleIds,
  };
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
  userId: string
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
  };
}

async function termBeforeUpdate(
  target: { policyId: string; termId: string; userId: string; scale: number },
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
}> {
  const { policyId, termId, userId, scale } = target;
  const existing = await repos().insurancePolicies.findById(policyId);
  const previousTerm = existing?.terms.find((t) => t.id === termId);
  if (!existing || !previousTerm) return {};
  const previous = {
    ...termExpenseParams(existing, previousTerm, userId),
    splitConfig: await storedTermSplit(termId, userId),
  };
  const next = {
    totalCost: (updates.totalCost === undefined ? previous.totalCost : updates.totalCost) ?? 0,
    monthlyCost: updates.monthlyCost === undefined ? previous.monthlyCost : updates.monthlyCost,
    startDate: updates.startDate ?? previous.startDate,
    endDate: updates.endDate ?? previous.endDate,
  };
  assertTermPremiumWithinCap(next, scale);
  const vehicleIds = updates.vehicleCoverage?.vehicleIds ?? previous.vehicleIds;
  const total = effectiveTermCost(next);
  const splitConfig = split
    ? requestedTermSplit(split, vehicleIds, total)
    : keptTermSplit(previous.splitConfig, vehicleIds, total);
  return { previous, splitConfig };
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
  const policies = await repos().insurancePolicies.findByUserId(user.id);
  const scale = await ownScale(c);
  return c.json({
    success: true,
    data: await Promise.all(policies.map((p) => ownPolicyToApi(p, user.id, scale))),
    count: policies.length,
  });
});

routes.get(
  '/vehicles/:vehicleId/policies',
  zValidator('param', vehiclePoliciesParamSchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const user = c.get('user');
    const { vehicleId } = c.req.valid('param');
    const access = await vehicleAccess(c, vehicleId);
    const seesDetails = requestResolver(c).can('vehicle.insurance.read', {
      kind: 'vehicle',
      vehicleId,
    }).allow;
    const policies = await repos().insurancePolicies.findByVehicleId(vehicleId);
    const scoped =
      access.role === 'owner'
        ? policies
        : policies.map((p) => sharedPolicyView(p, vehicleId, seesDetails));
    const scale = await repos().preferences.moneyScale(access.ownerId);
    const data =
      access.role === 'owner'
        ? await Promise.all(policies.map((p) => ownPolicyToApi(p, user.id, scale)))
        : scoped.map((p) => policyToApi(p, scale));
    return c.json({
      success: true,
      data,
      count: scoped.length,
    });
  }
);

routes.post('/', zValidator('json', createPolicySchema), authorize(ownAccount), async (c) => {
  const user = c.get('user');
  const scale = await ownScale(c);
  const body = c.req.valid('json');
  const parts = body.terms.map((t) => withoutSplit(insuranceTermFromApi(t, scale), scale));
  const data = { ...body, terms: parts.map((part) => part.term) };
  const splits = parts.map(({ term, split }) => {
    assertTermPremiumWithinCap({ ...term, totalCost: term.totalCost ?? 0 }, scale);
    return requestedTermSplit(
      split,
      term.vehicleCoverage.vehicleIds,
      effectiveTermCost({ ...term, totalCost: term.totalCost ?? 0 })
    );
  });
  const policy = await insuranceWrite(user.id, scale, async () => {
    const created = await repos().insurancePolicies.create(data, user.id);
    for (const [index, term] of created.terms.entries()) {
      await createTermExpenses({
        ...termExpenseParams(created, term, user.id),
        splitConfig: splits[index],
      });
    }
    await syncStructuredInsurance(created);
    return created;
  });

  return c.json(
    {
      success: true,
      data: await ownPolicyToApi(policy, user.id, scale),
      message: 'Insurance policy created successfully',
    },
    201
  );
});

routes.get('/:id', zValidator('param', idParamSchema), authorize(fromPolicyOwner), async (c) => {
  const user = c.get('user');
  const { id } = c.req.valid('param');
  await validateInsuranceOwnership(id, user.id);
  const policy = await repos().insurancePolicies.findById(id);
  if (!policy) throw new NotFoundError('Insurance policy');
  return c.json({ success: true, data: await ownPolicyToApi(policy, user.id, await ownScale(c)) });
});

routes.put(
  '/:id',
  zValidator('param', idParamSchema),
  zValidator('json', updatePolicySchema),
  authorize(fromPolicyOwner),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');
    await validateInsuranceOwnership(id, user.id);
    const data = c.req.valid('json');
    const policy = await repos().insurancePolicies.update(id, data, user.id);
    return c.json({
      success: true,
      data: await ownPolicyToApi(policy, user.id, await ownScale(c)),
      message: 'Insurance policy updated successfully',
    });
  }
);

routes.delete('/:id', zValidator('param', idParamSchema), authorize(fromPolicyOwner), async (c) => {
  const user = c.get('user');
  const { id } = c.req.valid('param');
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
  zValidator('json', addTermSchema),
  authorize(fromPolicyOwner),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');
    await validateInsuranceOwnership(id, user.id);
    const scale = await ownScale(c);
    const { term: termData, split } = withoutSplit(
      insuranceTermFromApi(c.req.valid('json'), scale),
      scale
    );
    assertTermPremiumWithinCap({ ...termData, totalCost: termData.totalCost ?? 0 }, scale);
    const splitConfig = requestedTermSplit(
      split,
      termData.vehicleCoverage.vehicleIds,
      effectiveTermCost({ ...termData, totalCost: termData.totalCost ?? 0 })
    );
    const policy = await insuranceWrite(user.id, scale, async () => {
      const added = await repos().insurancePolicies.addTerm(id, termData, user.id);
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
      });
      await syncStructuredInsurance(added);
      return added;
    });

    return c.json(
      {
        success: true,
        data: await ownPolicyToApi(policy, user.id, scale),
        message: 'Term added successfully',
      },
      201
    );
  }
);

routes.put(
  '/:id/terms/:termId',
  zValidator('param', termParamsSchema),
  zValidator('json', updateTermSchema),
  authorize(fromPolicyOwner),
  async (c) => {
    const user = c.get('user');
    const { id, termId } = c.req.valid('param');
    await validateInsuranceOwnership(id, user.id);
    const scale = await ownScale(c);
    const { term: updates, split } = withoutSplit(
      insuranceTermFromApi(c.req.valid('json'), scale),
      scale
    );
    const policy = await insuranceWrite(user.id, scale, async (removedPhotos) => {
      const { previous, splitConfig } = await termBeforeUpdate(
        { policyId: id, termId, userId: user.id, scale },
        updates,
        split
      );
      const updated = await repos().insurancePolicies.updateTerm(id, termId, updates, user.id);
      const updatedTerm = updated.terms.find((t) => t.id === termId);
      if (updatedTerm) {
        await updateTermExpenses(
          { ...termExpenseParams(updated, updatedTerm, user.id), splitConfig },
          previous,
          removedPhotos
        );
      }
      await syncStructuredInsurance(updated);
      return updated;
    });

    return c.json({
      success: true,
      data: await ownPolicyToApi(policy, user.id, scale),
      message: 'Term updated successfully',
    });
  }
);

routes.delete(
  '/:id/terms/:termId',
  zValidator('param', termParamsSchema),
  authorize(fromPolicyOwner),
  async (c) => {
    const user = c.get('user');
    const { id, termId } = c.req.valid('param');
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
      data: await ownPolicyToApi(policy, user.id, await ownScale(c)),
      message: 'Term deleted successfully',
    });
  }
);

routes.get(
  '/:id/claims',
  zValidator('param', idParamSchema),
  authorize(fromPolicyReaders),
  async (c) => {
    const { id } = c.req.valid('param');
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
  authorize(fromPolicyOwner),
  async (c) => {
    const user = c.get('user');
    const { id, claimId } = c.req.valid('param');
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
