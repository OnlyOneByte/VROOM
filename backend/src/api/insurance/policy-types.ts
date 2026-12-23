import type { InsurancePolicy, InsuranceTerm } from '../../db/schema';

export interface CreateTermInput {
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

export interface UpdateTermInput {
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
}

export interface UpdatePolicyData {
  company?: string;
  notes?: string | null;
  isActive?: boolean;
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
