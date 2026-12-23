import { z } from 'zod';
import { CONFIG } from '../../config';
import { COVERAGE_CODES } from '../../db/types';
import { schemaMessage } from '../../utils/coded-messages';

const ins = CONFIG.validation.insurance;

function amount(field: string, max: number) {
  return z
    .number()
    .finite()
    .min(0, `${field} must be non-negative`)
    .max(max, schemaMessage('AMOUNT_TOO_HIGH', { field, max }));
}

const limit = amount('Coverage limit', ins.maxCoverageLimit).nullish();

const coverageSchema = z.object({
  vehicleId: z.string().min(1).nullish(),
  code: z.enum(COVERAGE_CODES),
  label: z.string().trim().max(ins.coverageDescriptionMaxLength).nullish(),
  limitPerPerson: limit,
  limitPerAccident: limit,
  limitAmount: limit,
  limitPerDay: limit,
  deductible: amount('Deductible', ins.maxDeductible).nullish(),
});

export type CoverageInput = z.infer<typeof coverageSchema>;

const eachCodeOncePerCar = (coverages: CoverageInput[]) => {
  const keys = coverages
    .filter((c) => c.code !== 'other')
    .map((c) => `${c.vehicleId ?? ''}\u0000${c.code}`);
  return new Set(keys).size === keys.length;
};

const discountSchema = z.object({
  label: z
    .string()
    .trim()
    .min(1, 'Discount name is required')
    .max(ins.coverageDescriptionMaxLength),
  amount: amount('Discount', CONFIG.validation.expense.maxAmount).nullish(),
});

export type DiscountInput = z.infer<typeof discountSchema>;

export const termDetailsSchema = z.object({
  coverages: z
    .array(coverageSchema)
    .refine(eachCodeOncePerCar, 'Each coverage can be listed once per car')
    .optional(),
  discounts: z.array(discountSchema).optional(),
});

export type TermDetailsInput = z.infer<typeof termDetailsSchema>;

const driverSchema = z.object({
  name: z.string().trim().min(1, 'Driver name is required').max(ins.agentNameMaxLength),
  relationship: z.string().trim().max(ins.agentNameMaxLength).nullish(),
  excluded: z.boolean().optional(),
});

export type DriverInput = z.infer<typeof driverSchema>;

const phone = z.string().trim().max(ins.agentPhoneMaxLength).nullish();

const webAddress = z
  .string()
  .trim()
  .max(ins.notesMaxLength)
  .url('Enter a web address')
  .refine((value) => /^https?:\/\//i.test(value), 'The portal link must start with http or https')
  .nullish();

export const policyDetailsSchema = z.object({
  claimsPhone: phone,
  roadsidePhone: phone,
  portalUrl: webAddress,
  drivers: z.array(driverSchema).optional(),
});

export type PolicyDetailsInput = z.infer<typeof policyDetailsSchema>;
