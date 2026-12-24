import { z } from 'zod';
import { termBillingMonths } from '../../utils/calculations';
import { isValidTimeZone, zonedParts } from '../../utils/time-zone';
import type { FullTerm } from './read';

export const premiumCheckQuery = z.object({
  timeZone: z.string().max(64).refine(isValidTimeZone, 'Unknown time zone'),
});

export interface PremiumCheck {
  stored: number;
  recalculated: number;
  offer: boolean;
}

const FORM_SAVE_HOUR = 12;

function pricedByMonth(term: FullTerm): boolean {
  return !((term.totalCost ?? 0) > 0) && (term.monthlyCost ?? 0) > 0;
}

function storedPremium(term: FullTerm): number {
  return term.premiumRows.reduce((sum, row) => sum + row.expenseAmount, 0);
}

function recalculatedPremium(term: FullTerm, timeZone: string): number {
  if ((term.totalCost ?? 0) > 0) return term.totalCost ?? 0;
  return (term.monthlyCost ?? 0) * termBillingMonths(term.startDate, term.endDate, timeZone);
}

function oneRowPerCoveredCar(term: FullTerm): boolean {
  const cars = new Set(term.vehicles.map((car) => car.vehicleId));
  const rowCars = new Set(term.premiumRows.map((row) => row.vehicleId));
  return (
    cars.size > 0 &&
    term.premiumRows.length === cars.size &&
    rowCars.size === cars.size &&
    [...cars].every((car) => rowCars.has(car))
  );
}

function savedFromTheFormIn(instant: Date, timeZone: string): boolean {
  const parts = zonedParts(instant, timeZone);
  return parts.hour === FORM_SAVE_HOUR && parts.minute === 0 && parts.second === 0;
}

function storedWithUtcMonths(term: FullTerm, stored: number): boolean {
  return stored === (term.monthlyCost ?? 0) * termBillingMonths(term.startDate, term.endDate);
}

export function premiumCheck(term: FullTerm, timeZone: string): PremiumCheck {
  const stored = storedPremium(term);
  const recalculated = recalculatedPremium(term, timeZone);
  const offer =
    recalculated < stored &&
    pricedByMonth(term) &&
    oneRowPerCoveredCar(term) &&
    storedWithUtcMonths(term, stored) &&
    savedFromTheFormIn(term.startDate, timeZone) &&
    savedFromTheFormIn(term.endDate, timeZone);
  return { stored, recalculated, offer };
}

export function premiumCheckToApi(check: PremiumCheck, scale: number) {
  return {
    stored: check.stored / scale,
    recalculated: check.recalculated / scale,
    offer: check.offer,
  };
}
