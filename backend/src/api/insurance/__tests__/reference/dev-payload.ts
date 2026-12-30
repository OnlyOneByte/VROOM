import { withoutUnreleasedColumns } from '../../../../db/schema';
import { insuranceTermToApi, splitConfigToApi } from '../../../../utils/money';
import type { FullPolicy, FullTerm, InsuranceCoverage, InsuranceTermVehicle } from './dev-read';
import { splitFromRows } from './dev-term-split';

const toMoney = (value: number | null, scale: number) => (value === null ? null : value / scale);

function coverageToApi(coverage: InsuranceCoverage, scale: number) {
  return {
    id: coverage.id,
    vehicleId: coverage.vehicleId,
    code: coverage.code,
    label: coverage.label,
    limitPerPerson: toMoney(coverage.limitPerPerson, scale),
    limitPerAccident: toMoney(coverage.limitPerAccident, scale),
    limitAmount: toMoney(coverage.limitAmount, scale),
    limitPerDay: toMoney(coverage.limitPerDay, scale),
    deductible: toMoney(coverage.deductible, scale),
    fromBefore: coverage.fromBefore,
  };
}

function carToApi(car: InsuranceTermVehicle, scale: number, withLienholder: boolean) {
  return {
    vehicleId: car.vehicleId,
    premiumAmount: toMoney(car.premiumAmount, scale),
    addedOn: car.addedOn,
    removedOn: car.removedOn,
    ...(withLienholder ? { lienholder: car.lienholder } : {}),
  };
}

function sharesOf(rows: FullTerm['premiumRows'], scale: number) {
  return [...rows]
    .sort((a, b) => a.vehicleId.localeCompare(b.vehicleId))
    .map((row) => ({ vehicleId: row.vehicleId, amount: row.expenseAmount / scale }));
}

function ownerTermToApi(term: FullTerm, scale: number) {
  const { vehicles, coverages, discounts, premiumRows, ...row } = term;
  const split = splitFromRows(premiumRows);
  return {
    ...insuranceTermToApi(withoutUnreleasedColumns('insurance_terms', row), scale),
    premiumSplit: split ? splitConfigToApi(split, scale) : null,
    premiumShares: sharesOf(premiumRows, scale),
    vehicles: vehicles.map((car) => carToApi(car, scale, true)),
    coverages: coverages.map((coverage) => coverageToApi(coverage, scale)),
    discounts: discounts.map((d) => ({
      id: d.id,
      label: d.label,
      amount: toMoney(d.amount, scale),
    })),
  };
}

export function ownerPolicyToApi(policy: FullPolicy, scale: number) {
  return {
    ...policy,
    terms: policy.terms.map((term) => ownerTermToApi(term, scale)),
    drivers: policy.drivers.map((d) => ({
      id: d.id,
      name: d.name,
      relationship: d.relationship,
      excluded: d.excluded,
      position: d.position,
    })),
  };
}

function sharedTermToApi(
  term: FullTerm,
  policy: FullPolicy,
  vehicleId: string,
  seesDetails: boolean,
  scale: number
) {
  const summary = {
    id: term.id,
    policyId: term.policyId,
    startDate: term.startDate,
    endDate: term.endDate,
    status: term.status,
    cancelledOn: term.cancelledOn,
  };
  if (!seesDetails) return summary;
  const cars = term.vehicles.filter((car) => car.vehicleId === vehicleId);
  return {
    ...summary,
    policyNumber: term.policyNumberOverride ?? policy.policyNumber,
    paymentPlan: term.paymentPlan,
    firstDueDate: term.firstDueDate,
    premiumShares: sharesOf(
      term.premiumRows.filter((row) => row.vehicleId === vehicleId),
      scale
    ),
    vehicles: cars.map((car) => carToApi(car, scale, false)),
    coverages: term.coverages
      .filter((coverage) => coverage.vehicleId === null || coverage.vehicleId === vehicleId)
      .map((coverage) => coverageToApi(coverage, scale)),
  };
}

export function sharedPolicyToApi(
  policy: FullPolicy,
  vehicleId: string,
  seesDetails: boolean,
  scale: number
) {
  const termVehicleCoverage = policy.termVehicleCoverage.filter((c) => c.vehicleId === vehicleId);
  const covered = new Set(termVehicleCoverage.map((c) => c.termId));
  return {
    id: policy.id,
    company: policy.company,
    isActive: policy.isActive,
    createdAt: policy.createdAt,
    updatedAt: policy.updatedAt,
    claimsPhone: policy.claimsPhone,
    roadsidePhone: policy.roadsidePhone,
    ...(seesDetails ? { policyNumber: policy.policyNumber } : {}),
    terms: policy.terms
      .filter((term) => covered.has(term.id))
      .map((term) => sharedTermToApi(term, policy, vehicleId, seesDetails, scale)),
    termVehicleCoverage,
    vehicleIds: policy.vehicleIds.filter((id) => id === vehicleId),
  };
}

export const DEV_SOURCE = '37abb8b:backend/src/api/insurance/payload.ts';
