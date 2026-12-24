import { zValidator as honoZValidator } from '@hono/zod-validator';
import type { ValidationTargets } from 'hono';
import type { ZodError, ZodType } from 'zod';
import { z } from 'zod';
import type { InsurancePolicyWithVehicles } from '../api/insurance/policy-types';
import { repos } from '../app-context';
import { CONFIG } from '../config';
import { isElectricFuelType } from '../db/types';
import { createErrorResponse, NotFoundError, ValidationError } from '../errors';
import { markSafeBeforeSession } from '../permissions/route-guard';
import { schemaMessage, withMessageCodes } from './coded-messages';
import { isValidTimeZone } from './time-zone';

export const MAX_ODOMETER_READING = CONFIG.validation.vehicle.maxOdometerReading;
export const ODOMETER_TOO_HIGH_MESSAGE = schemaMessage('ODOMETER_TOO_HIGH', {
  max: MAX_ODOMETER_READING,
});
export const VOLUME_TOO_HIGH_MESSAGE = schemaMessage('VOLUME_TOO_HIGH', {
  max: CONFIG.validation.expense.maxVolume,
});

function describeIssue(issue: ZodError['issues'][number]): string {
  const path = issue.path.join('.');
  return path ? `${path}: ${issue.message}` : issue.message;
}

export function zValidator<Target extends keyof ValidationTargets, Schema extends ZodType>(
  target: Target,
  schema: Schema
) {
  return markSafeBeforeSession(
    honoZValidator(target, schema, (result, c) => {
      if (result.success) return;
      const { issues } = result.error;
      return c.json(
        createErrorResponse(
          'ValidationError',
          issues.length === 1
            ? `Invalid ${target}: ${describeIssue(issues[0])}`
            : `Invalid ${target}: ${issues.map(describeIssue).join('; ')}`,
          { target, issues: withMessageCodes(issues) }
        ),
        400
      );
    })
  );
}

const clampedPaginationFields = {
  limit: z.coerce.number().int().min(1).max(CONFIG.pagination.maxPageSize).optional(),
  offset: z.coerce.number().int().min(0).optional(),
} as const;

const NOON_ANCHOR_LEEWAY_MS = 12 * 60 * 60 * 1000;

export function noonAnchoredDateIsNotInTheFuture(date: Date): boolean {
  return date.getTime() <= Date.now() + NOON_ANCHOR_LEEWAY_MS;
}

const DATE_INPUT_MIN_YEAR = 1900;
const DATE_INPUT_MAX_YEAR = 2100;
const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;
const INVALID_DATE_MESSAGE = 'Enter a valid date';
export const DATE_OUT_OF_RANGE_MESSAGE = `Date must be between ${DATE_INPUT_MIN_YEAR} and ${DATE_INPUT_MAX_YEAR}`;

export function isDateInputYear(year: number): boolean {
  return year >= DATE_INPUT_MIN_YEAR && year <= DATE_INPUT_MAX_YEAR;
}

export const dateInput = z
  .union([z.string().trim().regex(ISO_DATE_PREFIX, INVALID_DATE_MESSAGE), z.date()], {
    error: INVALID_DATE_MESSAGE,
  })
  .pipe(z.coerce.date({ error: INVALID_DATE_MESSAGE }))
  .refine((date) => isDateInputYear(date.getUTCFullYear()), {
    error: DATE_OUT_OF_RANGE_MESSAGE,
  });

export const WHOLE_DISTANCE_MESSAGE = 'Enter whole kilometres or miles';

export const commonSchemas = {
  clampedPaginationFields,

  idParam: z.object({
    id: z.string().min(1, 'ID is required'),
  }),

  vehicleIdParam: z.object({
    vehicleId: z.string().min(1, 'Vehicle ID is required'),
  }),

  pagination: z.object({
    limit: z.coerce.number().int().positive().max(100).optional().default(50),
    offset: z.coerce.number().int().min(0).optional().default(0),
  }),
};

export async function validateInsuranceOwnership(
  insuranceId: string,
  userId: string
): Promise<InsurancePolicyWithVehicles> {
  const insurance = await repos().insurancePolicies.findById(insuranceId);
  if (!insurance) {
    throw new NotFoundError('Insurance policy');
  }

  if (insurance.userId !== userId) {
    throw new NotFoundError('Insurance policy');
  }

  return insurance;
}

export function validateFuelExpenseData(
  category: string,
  mileage: number | null | undefined,
  volume: number | null | undefined,
  fuelType: string | null | undefined
): void {
  if (category === 'fuel') {
    if (!volume || !mileage) {
      if (isElectricFuelType(fuelType ?? null)) {
        throw new ValidationError('Charging expenses require charge amount (kWh) and mileage data');
      }
      throw new ValidationError('Fuel expenses require fuel amount and mileage data');
    }
  }
}

const MAX_TIME_ZONE_LENGTH = 64;

export const knownTimeZoneOrNone = z
  .unknown()
  .transform((value) =>
    typeof value === 'string' && value.length <= MAX_TIME_ZONE_LENGTH && isValidTimeZone(value)
      ? value
      : undefined
  )
  .optional();

export const DUPLICATE_VEHICLE_MESSAGE = 'Each vehicle can only appear once';

export function hasUniqueVehicleIds(vehicleIds: readonly string[]): boolean {
  return new Set(vehicleIds).size === vehicleIds.length;
}
