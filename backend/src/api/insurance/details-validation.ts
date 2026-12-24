import { z } from 'zod';
import { CONFIG } from '../../config';
import { COVERAGE_CODES } from '../../db/types';
import {
  boundedDollarsToCents,
  expenseDollarsToCents,
  PARSED_SCALE,
  toParsedUnits,
} from '../../utils/money';

const ins = CONFIG.validation.insurance;

const READ_BACK_AS_EMPTY = new Set(['null', 'NULL', 'undefined']);

const NUL = String.fromCharCode(0);
const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function unstorableText(v: string): string | null {
  if (READ_BACK_AS_EMPTY.has(v))
    return "Use other words: null and undefined can't be saved as text";
  if (v.includes(NUL) || UNPAIRED_SURROGATE.test(v)) {
    return 'Remove the hidden or broken characters from this text';
  }
  return null;
}

const refuseUnstorable = (v: string, ctx: z.RefinementCtx) => {
  const message = unstorableText(v);
  if (message) ctx.addIssue({ code: 'custom', message });
};

const storable = (text: z.ZodString) => text.superRefine(refuseUnstorable);

const exactInParsedUnits = (major: number) => toParsedUnits(major) / PARSED_SCALE === major;

const exact = (label: string) => (n: z.ZodNumber) =>
  n
    .min(0, `${label} can't be negative`)
    .refine(exactInParsedUnits, `${label} has too many decimal places for any currency`);

const limit = (label: string) =>
  boundedDollarsToCents(label, ins.maxCoverageLimit, exact(label)).nullable().optional();

const coverageSchema = z.object({
  vehicleId: z.string().min(1).nullable(),
  code: z.enum(COVERAGE_CODES),
  label: storable(z.string().trim().max(ins.coverageLabelMaxLength)).nullable().optional(),
  limitPerPerson: limit('Limit per person'),
  limitPerAccident: limit('Limit per accident'),
  limitAmount: limit('Limit'),
  limitPerDay: limit('Limit per day'),
  deductible: boundedDollarsToCents('Deductible', ins.maxDeductible, exact('Deductible'))
    .nullable()
    .optional(),
});

export type CoverageInput = z.infer<typeof coverageSchema>;

const coverageKey = (c: CoverageInput) => `${c.vehicleId ?? ''}:${c.code}`;

const discountSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  label: storable(z.string().trim().min(1, 'Name the discount').max(ins.coverageLabelMaxLength)),
  amount: expenseDollarsToCents(exact('Discount')).nullable().optional(),
});

export const termDetailsSchema = z.object({
  coverages: z
    .array(coverageSchema)
    .max(ins.maxCoverageRows)
    .refine((rows) => {
      const keys = rows.filter((c) => c.code !== 'other').map(coverageKey);
      return new Set(keys).size === keys.length;
    }, 'Each coverage can only be listed once per car')
    .optional(),
  discounts: z.array(discountSchema).max(ins.maxCoverageRows).optional(),
});

export type TermDetailsInput = z.infer<typeof termDetailsSchema>;

const phone = storable(z.string().trim().max(ins.agentPhoneMaxLength)).nullable().optional();

const driverSchema = z.object({
  name: storable(z.string().trim().min(1, 'Name the driver').max(ins.agentNameMaxLength)),
  relationship: storable(z.string().trim().max(ins.agentNameMaxLength)).nullable().optional(),
  excluded: z.boolean().optional(),
});

export const policyDetailsSchema = z.object({
  claimsPhone: phone,
  roadsidePhone: phone,
  portalUrl: z
    .union([
      z.literal(''),
      z.url({ protocol: /^https?$/, error: 'Use a web address that starts with https://' }),
    ])
    .refine((u) => u.length <= ins.portalUrlMaxLength, 'That web address is too long')
    .superRefine(refuseUnstorable)
    .nullable()
    .optional(),
  drivers: z.array(driverSchema).max(ins.maxDrivers).optional(),
});

export type PolicyDetailsInput = z.infer<typeof policyDetailsSchema>;
