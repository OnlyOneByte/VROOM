import { and, desc, eq, type SQL, sql } from 'drizzle-orm';
import { aliasedColumns, decodeAliased, insertSelect, rawAll } from '../../db/dialect';
import type { AppDb } from '../../db/handle';
import { writeUnderLocks } from '../../db/row-locks';
import type { InsuranceClaim } from '../../db/schema';
import {
  insuranceClaims,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  users,
  vehicles,
} from '../../db/schema';
import { DatabaseError, NotFoundError } from '../../errors';
import { logger } from '../../utils/logger';
import { ownerCurrencyIs } from '../settings/repository';
import { ownPolicy, policyWriteLocks, usableCar } from './write-statement';

interface CreateClaimInput {
  claimDate: Date;
  claimType: string;
  description?: string;
  status?: string;
  payoutAmount?: number;
  faultDesignation?: string;
  termId?: string;
  vehicleId?: string;
}

interface UpdateClaimInput {
  claimDate?: Date;
  claimType?: string;
  description?: string | null;
  status?: string;
  payoutAmount?: number | null;
  faultDesignation?: string | null;
  termId?: string | null;
  vehicleId?: string | null;
}

const PATCH_FIELDS = [
  'claimDate',
  'claimType',
  'description',
  'status',
  'payoutAmount',
  'faultDesignation',
  'termId',
  'vehicleId',
] as const;

export function claimPatch(updates: UpdateClaimInput): Record<string, unknown> {
  const patch: Record<string, unknown> = { updatedAt: new Date() };
  for (const field of PATCH_FIELDS) {
    if (updates[field] !== undefined) patch[field] = updates[field];
  }
  return patch;
}

function claimValues(policyId: string, data: CreateClaimInput) {
  return {
    policyId,
    claimDate: data.claimDate,
    claimType: data.claimType,
    description: data.description ?? null,
    status: data.status ?? 'filed',
    payoutAmount: data.payoutAmount ?? null,
    faultDesignation: data.faultDesignation ?? null,
    termId: data.termId ?? null,
    vehicleId: data.vehicleId ?? null,
  };
}

function termOnPolicy(policyId: string, termId: string): SQL {
  return sql`exists (select 1 from ${insuranceTerms} where ${insuranceTerms.id} = ${termId} and ${insuranceTerms.policyId} = ${policyId})`;
}

function carCoveredByPolicy(policyId: string, car: string, termId: string | null): SQL {
  const onTerm = termId ? sql` and ${insuranceTermVehicles.termId} = ${termId}` : sql``;
  return sql`exists (select 1 from ${insuranceTermVehicles} inner join ${insuranceTerms} on ${insuranceTerms.id} = ${insuranceTermVehicles.termId} where ${insuranceTerms.policyId} = ${policyId} and ${insuranceTermVehicles.vehicleId} = ${car}${onTerm})`;
}

const HOLDS = sql`1 = 1`;
const FAILS = sql`1 = 0`;
const flag = (condition: SQL) => sql`case when ${condition} then 1 else 0 end`;

function ownedCar(car: string, ownerId: string, also: SQL = HOLDS): SQL {
  return sql`exists (select 1 from ${vehicles} inner join ${users} on ${users.id} = ${vehicles.userId} where ${vehicles.id} = ${car} and ${vehicles.userId} = ${ownerId} and ${users.disabledAt} is null and ${also})`;
}

export interface ClaimRefsHeld {
  policyOwned: boolean;
  termOnPolicy: boolean;
  covered: boolean;
  carOwned: boolean;
  carArchived: boolean;
}

export class InsuranceClaimRepository {
  constructor(private db: AppDb) {}

  async findByPolicyId(policyId: string): Promise<InsuranceClaim[]> {
    try {
      return await this.db
        .select()
        .from(insuranceClaims)
        .where(eq(insuranceClaims.policyId, policyId))
        .orderBy(desc(insuranceClaims.claimDate));
    } catch (error) {
      logger.error('Error fetching insurance claims', { policyId, error });
      throw new DatabaseError('Failed to fetch insurance claims', error);
    }
  }

  async findAccessTarget(
    claimId: string
  ): Promise<{ vehicleId: string | null; ownerId: string } | null> {
    const [row] = await this.db
      .select({ vehicleId: insuranceClaims.vehicleId, ownerId: insurancePolicies.userId })
      .from(insuranceClaims)
      .innerJoin(insurancePolicies, eq(insuranceClaims.policyId, insurancePolicies.id))
      .where(eq(insuranceClaims.id, claimId))
      .limit(1);
    return row ?? null;
  }

  async findOwnerUserId(claimId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ userId: insurancePolicies.userId })
      .from(insuranceClaims)
      .innerJoin(insurancePolicies, eq(insuranceClaims.policyId, insurancePolicies.id))
      .where(eq(insuranceClaims.id, claimId))
      .limit(1);
    return row?.userId ?? null;
  }

  async findById(policyId: string, claimId: string): Promise<InsuranceClaim> {
    const [claim] = await this.db
      .select()
      .from(insuranceClaims)
      .where(and(eq(insuranceClaims.id, claimId), eq(insuranceClaims.policyId, policyId)));
    if (!claim) {
      throw new NotFoundError('Insurance claim');
    }
    return claim;
  }

  async create(policyId: string, data: CreateClaimInput): Promise<InsuranceClaim> {
    try {
      const [claim] = await this.db
        .insert(insuranceClaims)
        .values(claimValues(policyId, data))
        .returning();
      if (!claim) {
        throw new DatabaseError('Failed to create insurance claim');
      }
      return claim;
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      logger.error('Error creating insurance claim', { policyId, error });
      throw new DatabaseError('Failed to create insurance claim', error);
    }
  }

  async createIfCurrency(
    policyId: string,
    data: CreateClaimInput,
    ownerId: string,
    currency: string
  ): Promise<InsuranceClaim | null> {
    const car = data.vehicleId ?? null;
    const termId = data.termId ?? null;
    const guard = and(
      eq(users.id, ownerId),
      sql`exists (${ownPolicy(policyId, ownerId)})`,
      ownerCurrencyIs(ownerId, currency),
      termId ? termOnPolicy(policyId, termId) : undefined,
      car ? usableCar(car, ownerId) : undefined,
      car ? carCoveredByPolicy(policyId, car, termId) : undefined
    );
    const insert = insertSelect(
      insuranceClaims,
      claimValues(policyId, data),
      sql`from ${users} where ${guard}`
    );
    try {
      const [row] = await writeUnderLocks<Record<string, unknown>>(
        this.db,
        policyWriteLocks(ownerId, policyId, car ? [car] : []),
        sql`${insert} returning ${aliasedColumns(insuranceClaims, 'c')}`
      );
      return row ? decodeAliased<InsuranceClaim>(insuranceClaims, row, 'c') : null;
    } catch (error) {
      logger.error('Error creating insurance claim', { policyId, error });
      throw new DatabaseError('Failed to create insurance claim', error);
    }
  }

  async refsHeld(
    policyId: string,
    ownerId: string,
    refs: { termId?: string | null; vehicleId?: string | null }
  ): Promise<ClaimRefsHeld> {
    const car = refs.vehicleId ?? null;
    const termId = refs.termId ?? null;
    const archived = sql`${vehicles.archivedAt} is not null`;
    const policyOwned = sql`exists (${ownPolicy(policyId, ownerId)})`;
    const [row] = await rawAll<Record<string, unknown>>(
      this.db,
      sql`select ${flag(policyOwned)} as policy_owned,
        ${flag(termId ? termOnPolicy(policyId, termId) : HOLDS)} as term_on_policy,
        ${flag(car ? carCoveredByPolicy(policyId, car, termId) : HOLDS)} as covered,
        ${flag(car ? ownedCar(car, ownerId) : HOLDS)} as car_owned,
        ${flag(car ? ownedCar(car, ownerId, archived) : FAILS)} as car_archived`
    );
    const held = (column: string) => Number(row?.[column]) === 1;
    return {
      policyOwned: held('policy_owned'),
      termOnPolicy: held('term_on_policy'),
      covered: held('covered'),
      carOwned: held('car_owned'),
      carArchived: held('car_archived'),
    };
  }

  async update(
    policyId: string,
    claimId: string,
    updates: UpdateClaimInput
  ): Promise<InsuranceClaim> {
    const patch = claimPatch(updates);

    try {
      const [claim] = await this.db
        .update(insuranceClaims)
        .set(patch)
        .where(and(eq(insuranceClaims.id, claimId), eq(insuranceClaims.policyId, policyId)))
        .returning();
      if (!claim) {
        throw new NotFoundError('Insurance claim');
      }
      return claim;
    } catch (error) {
      if (error instanceof NotFoundError) throw error;
      logger.error('Error updating insurance claim', { policyId, claimId, error });
      throw new DatabaseError('Failed to update insurance claim', error);
    }
  }

  async delete(policyId: string, claimId: string): Promise<void> {
    await this.findById(policyId, claimId);
    try {
      await this.db
        .delete(insuranceClaims)
        .where(and(eq(insuranceClaims.id, claimId), eq(insuranceClaims.policyId, policyId)));
    } catch (error) {
      logger.error('Error deleting insurance claim', { policyId, claimId, error });
      throw new DatabaseError('Failed to delete insurance claim', error);
    }
  }
}
