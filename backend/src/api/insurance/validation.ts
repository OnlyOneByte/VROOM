import { z } from 'zod';
import { CONFIG } from '../../config';
import { COVERAGE_CODES } from '../../db/types';
import { boundedDollarsToCents, expenseDollarsToCents } from '../../utils/money';
import { DUPLICATE_VEHICLE_MESSAGE, dateInput, hasUniqueVehicleIds } from '../../utils/validation';
import { splitConfigSchema } from '../expenses/validation';

const ins = CONFIG.validation.insurance;

const deductibleAmount = boundedDollarsToCents('Deductible', ins.maxDeductible, (n) =>
  n.positive('Deductible must be positive')
);
const coverageLimit = boundedDollarsToCents('Coverage limit', ins.maxCoverageLimit, (n) =>
  n.positive('Coverage limit must be positive')
);
const coverageDeductible = boundedDollarsToCents('Deductible', ins.maxDeductible, (n) =>
  n.min(0, 'Deductible must be non-negative')
);

const coverageSchema = z.object({
  id: z.string().min(1).optional(),
  vehicleId: z.string().min(1).nullish(),
  code: z.enum(COVERAGE_CODES),
  label: z.string().max(ins.coverageDescriptionMaxLength).nullish(),
  limitPerPerson: coverageLimit.nullish(),
  limitPerAccident: coverageLimit.nullish(),
  limitAmount: coverageLimit.nullish(),
  limitPerDay: coverageLimit.nullish(),
  deductible: coverageDeductible.nullish(),
});

type CoverageEntry = z.infer<typeof coverageSchema>;

const hasDistinctCoverages = (coverages: CoverageEntry[]) => {
  const coded = coverages.filter((c) => c.code !== 'other');
  const keys = coded.map((c) => `${c.vehicleId ?? ''}\u0000${c.code}`);
  const ids = coverages.flatMap((c) => (c.id === undefined ? [] : [c.id]));
  return new Set(keys).size === keys.length && new Set(ids).size === ids.length;
};

const coveragesSchema = z
  .array(coverageSchema)
  .refine(hasDistinctCoverages, 'Each coverage can be listed once per car');

const discountsSchema = z.array(
  z.object({
    label: z
      .string()
      .trim()
      .min(1, 'Discount name is required')
      .max(ins.coverageDescriptionMaxLength),
    amount: expenseDollarsToCents((n) => n.min(0, 'Discount must be non-negative')).nullish(),
  })
);

const driversSchema = z.array(
  z.object({
    name: z.string().trim().min(1, 'Driver name is required').max(ins.agentNameMaxLength),
    relationship: z.string().max(ins.agentNameMaxLength).nullish(),
    excluded: z.boolean().optional(),
  })
);

const phone = z.string().max(ins.agentPhoneMaxLength);

const coversListedCars = (data: {
  coverages?: CoverageEntry[];
  vehicleCoverage: { vehicleIds: string[] };
}) =>
  (data.coverages ?? []).every(
    (c) => c.vehicleId == null || data.vehicleCoverage.vehicleIds.includes(c.vehicleId)
  );
const termVehicleCoverageSchema = z.object({
  vehicleIds: z
    .array(z.string().min(1))
    .min(1, 'At least one vehicle required')
    .refine(hasUniqueVehicleIds, DUPLICATE_VEHICLE_MESSAGE),
});

const baseTermFields = {
  startDate: dateInput,
  endDate: dateInput,
  policyNumber: z.string().max(ins.policyNumberMaxLength).optional(),
  coverageDescription: z.string().max(ins.coverageDescriptionMaxLength).optional(),
  deductibleAmount: deductibleAmount.optional(),
  coverageLimit: coverageLimit.optional(),
  agentName: z.string().max(ins.agentNameMaxLength).optional(),
  agentPhone: z.string().max(ins.agentPhoneMaxLength).optional(),
  agentEmail: z.string().email().max(ins.agentEmailMaxLength).optional(),
  totalCost: expenseDollarsToCents((n) => n.min(0, 'Total cost must be non-negative')).optional(),
  monthlyCost: expenseDollarsToCents((n) =>
    n.min(0, 'Monthly cost must be non-negative')
  ).optional(),
  premiumFrequency: z.string().max(ins.premiumFrequencyMaxLength).optional(),
  paymentAmount: expenseDollarsToCents((n) =>
    n.min(0, 'Payment amount must be non-negative')
  ).optional(),
  splitConfig: splitConfigSchema.optional(),
  coverages: coveragesSchema.optional(),
  discounts: discountsSchema.optional(),
};

export const createTermSchema = z
  .object({
    ...baseTermFields,
    vehicleCoverage: termVehicleCoverageSchema,
  })
  .refine((data) => data.endDate > data.startDate, {
    message: 'End date must be after start date',
  })
  .refine(coversListedCars, { message: 'That car is not on this term' });

export const updateTermSchema = z
  .object({
    startDate: dateInput.optional(),
    endDate: dateInput.optional(),
    policyNumber: z.string().max(ins.policyNumberMaxLength).nullish(),
    coverageDescription: z.string().max(ins.coverageDescriptionMaxLength).nullish(),
    deductibleAmount: deductibleAmount.nullish(),
    coverageLimit: coverageLimit.nullish(),
    agentName: z.string().max(ins.agentNameMaxLength).nullish(),
    agentPhone: z.string().max(ins.agentPhoneMaxLength).nullish(),
    agentEmail: z.string().email().max(ins.agentEmailMaxLength).nullish(),
    totalCost: expenseDollarsToCents((n) => n.min(0, 'Total cost must be non-negative')).nullish(),
    monthlyCost: expenseDollarsToCents((n) =>
      n.min(0, 'Monthly cost must be non-negative')
    ).nullish(),
    premiumFrequency: z.string().max(ins.premiumFrequencyMaxLength).nullish(),
    paymentAmount: expenseDollarsToCents((n) =>
      n.min(0, 'Payment amount must be non-negative')
    ).nullish(),
    vehicleCoverage: termVehicleCoverageSchema.optional(),
    splitConfig: splitConfigSchema.optional(),
    coverages: coveragesSchema.optional(),
    discounts: discountsSchema.optional(),
  })
  .refine(
    (data) => {
      if (data.startDate && data.endDate) {
        return data.endDate > data.startDate;
      }
      return true;
    },
    { message: 'End date must be after start date' }
  );

export const createPolicySchema = z.object({
  company: z.string().min(1, 'Company is required').max(ins.companyMaxLength),
  terms: z.array(createTermSchema).min(1, 'At least one term is required'),
  notes: z.string().max(ins.notesMaxLength).optional(),
  isActive: z.boolean().optional().default(true),
  claimsPhone: phone.optional(),
  roadsidePhone: phone.optional(),
  drivers: driversSchema.optional(),
});

export const updatePolicySchema = z.object({
  company: z.string().min(1, 'Company is required').max(ins.companyMaxLength).optional(),
  notes: z.string().max(ins.notesMaxLength).nullish(),
  isActive: z.boolean().optional(),
  claimsPhone: phone.nullish(),
  roadsidePhone: phone.nullish(),
  drivers: driversSchema.optional(),
});

export const addTermSchema = createTermSchema;
