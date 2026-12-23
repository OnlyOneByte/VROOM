import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../app-context';
import { ConflictError, NotFoundError, ValidationError } from '../../errors';
import { authorize } from '../../permissions/authorize';
import { minorUnitScale } from '../../utils/money';
import { zValidator } from '../../utils/validation';
import { currencyAtCheck } from '../settings/money-scale';
import { fromPolicyOwner, loadedPolicyAtCheck } from './access';
import {
  type CoverageInput,
  type PolicyDetailsInput,
  policyDetailsSchema,
  type TermDetailsInput,
  termDetailsSchema,
} from './details-validation';
import {
  coverageRows,
  discountRows,
  driverRows,
  savedAt,
  savePolicyDetails,
  saveTermDetails,
  type TermDetailsRows,
} from './details-write';
import { ownerPolicyToApi } from './payload';
import type { FullPolicy, FullTerm } from './read';

const detailsRoutes = new Hono();

const policyParams = z.object({ id: z.string().min(1, 'Insurance policy ID is required') });
const termParams = policyParams.extend({ termId: z.string().min(1, 'Term ID is required') });

const changedWhileSaving = () =>
  new ConflictError('This policy changed while saving. Reload and try again.');

function decimalPlaces(value: number): number {
  const [mantissa = '', exponent = '0'] = String(value).toLowerCase().split('e');
  return Math.max(0, (mantissa.split('.')[1]?.length ?? 0) - Number(exponent));
}

function exactMinor(major: number | null | undefined, scale: number): number | null {
  if (major == null) return null;
  const digits = Math.log10(scale);
  if (decimalPlaces(major) > digits) {
    throw new ValidationError(
      digits > 0
        ? `Amounts in this currency can have at most ${digits} decimal places`
        : 'Amounts in this currency must be whole numbers'
    );
  }
  return Math.round(major * scale);
}

function coverageValues(coverage: CoverageInput, scale: number) {
  return {
    vehicleId: coverage.vehicleId ?? null,
    code: coverage.code,
    label: coverage.label || null,
    limitPerPerson: exactMinor(coverage.limitPerPerson, scale),
    limitPerAccident: exactMinor(coverage.limitPerAccident, scale),
    limitAmount: exactMinor(coverage.limitAmount, scale),
    limitPerDay: exactMinor(coverage.limitPerDay, scale),
    deductible: exactMinor(coverage.deductible, scale),
  };
}

async function ownPolicy(c: Context, policyId: string) {
  const loaded = await loadedPolicyAtCheck(c, policyId);
  const userId = c.get('user').id;
  if (loaded.policy.userId !== userId) throw new NotFoundError('Insurance policy');
  const currency = currencyAtCheck(c, userId);
  return { ...loaded, userId, currency, scale: currency ? minorUnitScale(currency) : loaded.scale };
}

function termRows(term: FullTerm, body: TermDetailsInput, scale: number, now: Date) {
  const cars = new Set(term.vehicles.map((car) => car.vehicleId));
  if (body.coverages?.some((c) => c.vehicleId != null && !cars.has(c.vehicleId))) {
    throw new ValidationError('That car is not on this term');
  }
  const rows: TermDetailsRows = {};
  if (body.coverages) {
    rows.coverages = coverageRows(
      term.id,
      body.coverages.map((c) => coverageValues(c, scale)),
      now
    );
  }
  if (body.discounts) {
    rows.discounts = discountRows(
      term.id,
      body.discounts.map((d) => ({ label: d.label, amount: exactMinor(d.amount, scale) })),
      now
    );
  }
  return rows;
}

function withTerm(policy: FullPolicy, termId: string, rows: TermDetailsRows, now: Date) {
  const legacy = rows.coverages ? { deductibleAmount: null, coverageLimit: null } : {};
  return {
    ...policy,
    terms: policy.terms.map((term) =>
      term.id === termId
        ? {
            ...term,
            ...legacy,
            coverages: rows.coverages ?? term.coverages,
            discounts: rows.discounts ?? term.discounts,
            updatedAt: now,
          }
        : term
    ),
  };
}

function contactsOf(body: PolicyDetailsInput) {
  const contacts: Partial<Record<'claimsPhone' | 'roadsidePhone' | 'portalUrl', string | null>> =
    {};
  for (const key of ['claimsPhone', 'roadsidePhone', 'portalUrl'] as const) {
    const value = body[key];
    if (value !== undefined) contacts[key] = value || null;
  }
  return contacts;
}

detailsRoutes.put(
  '/:id/terms/:termId/details',
  zValidator('param', termParams),
  zValidator('json', termDetailsSchema),
  authorize(fromPolicyOwner),
  async (c) => {
    const { id, termId } = c.req.valid('param');
    const { policy, userId, currency, scale } = await ownPolicy(c, id);
    const term = policy.terms.find((t) => t.id === termId);
    if (!term) throw new NotFoundError('Term');
    const now = savedAt();
    const rows = termRows(term, c.req.valid('json'), scale, now);
    const saved = await saveTermDetails(
      appContext().asyncDb,
      { policyId: id, termId, userId, currency },
      rows,
      now
    );
    if (!saved) throw changedWhileSaving();
    return c.json({
      success: true,
      data: ownerPolicyToApi(withTerm(policy, termId, rows, now), scale),
      message: 'Coverage saved',
    });
  }
);

detailsRoutes.put(
  '/:id/details',
  zValidator('param', policyParams),
  zValidator('json', policyDetailsSchema),
  authorize(fromPolicyOwner),
  async (c) => {
    const { id } = c.req.valid('param');
    const { policy, userId, scale } = await ownPolicy(c, id);
    const body = c.req.valid('json');
    const now = savedAt();
    const contacts = contactsOf(body);
    const drivers = body.drivers && driverRows(id, body.drivers, now);
    const saved = await savePolicyDetails(
      appContext().asyncDb,
      { policyId: id, userId },
      { contacts, drivers },
      now
    );
    if (!saved) throw changedWhileSaving();
    const next = { ...policy, ...contacts, drivers: drivers ?? policy.drivers, updatedAt: now };
    return c.json({
      success: true,
      data: ownerPolicyToApi(next, scale),
      message: 'Policy details saved',
    });
  }
);

export { detailsRoutes };
