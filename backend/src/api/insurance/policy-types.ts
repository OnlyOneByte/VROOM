import type { InsurancePolicy, InsuranceTerm } from '../../db/schema';
import type { CoverageCode } from '../../db/types';

export interface CoverageInput {
  id?: string;
  vehicleId?: string | null;
  code: CoverageCode;
  label?: string | null;
  limitPerPerson?: number | null;
  limitPerAccident?: number | null;
  limitAmount?: number | null;
  limitPerDay?: number | null;
  deductible?: number | null;
}

export interface DiscountInput {
  label: string;
  amount?: number | null;
}

export interface DriverInput {
  name: string;
  relationship?: string | null;
  excluded?: boolean;
}

export interface TermDetailsInput {
  coverages?: CoverageInput[];
  discounts?: DiscountInput[];
}

export interface CreateTermInput extends TermDetailsInput {
  startDate: Date;
  endDate: Date;
  policyNumber?: string;
  coverageDescription?: string;
  deductibleAmount?: number;
  coverageLimit?: number;
  agentName?: string;
  agentPhone?: string;
  agentEmail?: string;
  totalCost?: number;
  monthlyCost?: number;
  premiumFrequency?: string;
  paymentAmount?: number;
  vehicleCoverage: { vehicleIds: string[] };
}

export interface UpdateTermInput extends TermDetailsInput {
  startDate?: Date;
  endDate?: Date;
  policyNumber?: string | null;
  coverageDescription?: string | null;
  deductibleAmount?: number | null;
  coverageLimit?: number | null;
  agentName?: string | null;
  agentPhone?: string | null;
  agentEmail?: string | null;
  totalCost?: number | null;
  monthlyCost?: number | null;
  premiumFrequency?: string | null;
  paymentAmount?: number | null;
  vehicleCoverage?: { vehicleIds: string[] };
}

export interface CreatePolicyData {
  company: string;
  terms: CreateTermInput[];
  notes?: string;
  isActive?: boolean;
  claimsPhone?: string;
  roadsidePhone?: string;
  drivers?: DriverInput[];
}

export interface UpdatePolicyData {
  company?: string;
  notes?: string | null;
  isActive?: boolean;
  claimsPhone?: string | null;
  roadsidePhone?: string | null;
  drivers?: DriverInput[];
}

export interface TermCoverageRow {
  termId: string;
  vehicleId: string;
}

export type PolicyCoverage = {
  terms: InsuranceTerm[];
  termVehicleCoverage: TermCoverageRow[];
  vehicleIds: string[];
};

export type InsurancePolicyWithVehicles = InsurancePolicy & PolicyCoverage;
