import { createId } from '@paralleldrive/cuid2';
import { and, count, desc, eq, gt, inArray, isNotNull, lt, ne, notInArray, sql } from 'drizzle-orm';
import { CONFIG } from '../../config';
import { insertionOrder, insertSelect, rawAll } from '../../db/dialect';
import type { AppDb, AppHandle } from '../../db/handle';
import { carChangedHands, lockAll, ownsCar, ownsCars, writeUnderLocks } from '../../db/row-locks';
import type { InsurancePolicy, InsuranceTerm } from '../../db/schema';
import {
  expenses,
  insuranceCoverages,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicleSelectionOrder,
  insuranceTermVehicles,
  nextInsuranceTermVehiclePosition,
  vehicles,
} from '../../db/schema';
import { ConflictError, DatabaseError, NotFoundError, ValidationError } from '../../errors';
import { termBillingMonths } from '../../utils/calculations';
import { chunk } from '../../utils/chunk';
import { logger } from '../../utils/logger';
import { ARCHIVED_CAR_MESSAGE, requireVehiclesOwner } from '../../utils/vehicle-access';
import { ownsCoveredCars } from './owner-scope';
import type {
  CreatePolicyData,
  CreateTermInput,
  InsurancePolicyWithVehicles,
  PolicyCoverage,
  TermCoverageRow,
  UpdatePolicyData,
  UpdateTermInput,
} from './policy-types';
import type { PremiumRepair } from './premium-recalculation';
import { unlessRolledBack } from './write-rollback';
import {
  decodeWrite,
  policyDeleteStatement,
  policyWriteLocks,
  type RemovedFiles,
} from './write-statement';

export type { TermCoverageRow } from './policy-types';

function notBefore(...previous: (Date | null | undefined)[]): Date {
  return new Date(Math.max(Date.now(), ...previous.map((at) => at?.getTime() ?? 0)));
}

// Owner-scoped lookups keep writes safe even if a caller skips the route ownership check.
function ownedPolicy(policyId: string, userId: string) {
  return and(eq(insurancePolicies.id, policyId), eq(insurancePolicies.userId, userId));
}

const COVERED_CAR_REMOVED =
  "This car has coverages saved on this term. Remove this car's coverages first";

function coverageOfDroppedCars(termId: string, keptVehicleIds: string[]) {
  return and(
    eq(insuranceCoverages.termId, termId),
    isNotNull(insuranceCoverages.vehicleId),
    notInArray(insuranceCoverages.vehicleId, keptVehicleIds)
  );
}

async function unlinkTermCars(tx: AppHandle, termId: string, keptVehicleIds: string[]) {
  const dropped = coverageOfDroppedCars(termId, keptVehicleIds);
  const termLinks = eq(insuranceTermVehicles.termId, termId);
  const unlinked = await tx
    .delete(insuranceTermVehicles)
    .where(and(termLinks, sql`not exists (select 1 from ${insuranceCoverages} where ${dropped})`))
    .returning({ vehicleId: insuranceTermVehicles.vehicleId });
  if (unlinked.length > 0) return;
  const covered = await tx
    .select({ id: insuranceCoverages.id })
    .from(insuranceCoverages)
    .where(dropped)
    .limit(1);
  if (covered.length > 0) throw new ConflictError(COVERED_CAR_REMOVED);
  await tx.delete(insuranceTermVehicles).where(termLinks);
}

export class InsurancePolicyRepository {
  constructor(private db: AppDb) {}

  private async insertJunctionRows(
    tx: AppHandle,
    term: { termId: string; ownerId: string },
    vehicleIds: string[]
  ): Promise<void> {
    for (const vehicleId of vehicleIds) {
      const row = { termId: term.termId, vehicleId, position: nextInsuranceTermVehiclePosition };
      const linked = await rawAll(
        tx,
        sql`${insertSelect(insuranceTermVehicles, row, sql`where ${ownsCar(vehicleId, term.ownerId)}`)} returning 1`
      );
      if (linked.length === 0) throw carChangedHands();
    }
  }

  private async fetchTermsAndCoverageByPolicy(
    handle: AppDb,
    policyIds: string[]
  ): Promise<Map<string, PolicyCoverage>> {
    const terms: InsuranceTerm[] = [];
    for (const ids of chunk(policyIds)) {
      terms.push(
        ...(await handle
          .select()
          .from(insuranceTerms)
          .where(inArray(insuranceTerms.policyId, ids))
          .orderBy(desc(insuranceTerms.endDate)))
      );
    }

    const coverageByTerm = new Map<string, TermCoverageRow[]>();
    for (const ids of chunk(terms.map((t) => t.id))) {
      const rows = await handle
        .select({
          termId: insuranceTermVehicles.termId,
          vehicleId: insuranceTermVehicles.vehicleId,
        })
        .from(insuranceTermVehicles)
        .where(inArray(insuranceTermVehicles.termId, ids))
        .orderBy(insuranceTermVehicleSelectionOrder);
      for (const row of rows) {
        coverageByTerm.set(row.termId, [...(coverageByTerm.get(row.termId) ?? []), row]);
      }
    }

    const byPolicy = new Map<string, PolicyCoverage>(
      policyIds.map((id) => [id, { terms: [], termVehicleCoverage: [], vehicleIds: [] }])
    );
    for (const term of terms) {
      const coverage = byPolicy.get(term.policyId);
      if (!coverage) continue;
      coverage.terms.push(term);
      coverage.termVehicleCoverage.push(...(coverageByTerm.get(term.id) ?? []));
    }
    for (const coverage of byPolicy.values()) {
      coverage.vehicleIds = [...new Set(coverage.termVehicleCoverage.map((tc) => tc.vehicleId))];
    }
    return byPolicy;
  }

  private async fetchTermsAndCoverage(handle: AppDb, policyId: string): Promise<PolicyCoverage> {
    const byPolicy = await this.fetchTermsAndCoverageByPolicy(handle, [policyId]);
    return byPolicy.get(policyId) ?? { terms: [], termVehicleCoverage: [], vehicleIds: [] };
  }

  private async attachTermsAndCoverage(
    policies: InsurancePolicy[]
  ): Promise<InsurancePolicyWithVehicles[]> {
    if (policies.length === 0) return [];
    const byPolicy = await this.fetchTermsAndCoverageByPolicy(
      this.db,
      policies.map((p) => p.id)
    );
    return policies.map((policy) => ({
      ...policy,
      ...(byPolicy.get(policy.id) ?? { terms: [], termVehicleCoverage: [], vehicleIds: [] }),
    }));
  }

  private async assertTermFits(
    tx: AppHandle,
    policyId: string,
    term: { startDate: Date; endDate: Date; vehicleIds: string[]; timeZone?: string },
    excludeTermId?: string
  ): Promise<void> {
    const limits = CONFIG.validation.insurance;
    if (termBillingMonths(term.startDate, term.endDate, term.timeZone) > limits.maxTermMonths) {
      throw new ValidationError(`A term can be at most ${limits.maxTermMonths} months long`);
    }
    if (!excludeTermId) {
      const [row] = await tx
        .select({ n: count() })
        .from(insuranceTerms)
        .where(eq(insuranceTerms.policyId, policyId));
      if ((row?.n ?? 0) >= limits.maxTerms) {
        throw new ValidationError(`A policy can have at most ${limits.maxTerms} terms`);
      }
    }
    if (term.vehicleIds.length === 0) return;
    const [overlap] = await tx
      .select({ id: insuranceTerms.id })
      .from(insuranceTerms)
      .innerJoin(insuranceTermVehicles, eq(insuranceTermVehicles.termId, insuranceTerms.id))
      .where(
        and(
          eq(insuranceTerms.policyId, policyId),
          inArray(insuranceTermVehicles.vehicleId, term.vehicleIds),
          lt(insuranceTerms.startDate, term.endDate),
          gt(insuranceTerms.endDate, term.startDate),
          excludeTermId ? ne(insuranceTerms.id, excludeTermId) : undefined
        )
      )
      .limit(1);
    if (overlap) {
      throw new ValidationError(
        'This term overlaps another term on this policy for the same vehicle'
      );
    }
  }

  async create(
    data: CreatePolicyData,
    userId: string,
    timeZone?: string
  ): Promise<InsurancePolicyWithVehicles> {
    try {
      const allVehicleIds = [...new Set(data.terms.flatMap((t) => t.vehicleCoverage.vehicleIds))];

      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Policy creation requires sequential steps within a transaction
      return await this.db.transaction(async (tx) => {
        await requireVehiclesOwner(allVehicleIds, userId, tx);
        const policyId = createId();
        const now = new Date();
        const isActive = data.isActive !== false;

        const [policy] = await tx
          .insert(insurancePolicies)
          .values({
            id: policyId,
            userId,
            company: data.company,
            isActive,
            notes: data.notes ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        if (!policy) throw new Error('Policy insert returned no row');

        const insertedTerms: InsuranceTerm[] = [];
        const termCoverage: TermCoverageRow[] = [];

        for (const term of data.terms) {
          await this.assertTermFits(tx, policyId, {
            startDate: term.startDate,
            endDate: term.endDate,
            vehicleIds: term.vehicleCoverage.vehicleIds,
            timeZone,
          });
          const termId = createId();
          const [insertedTerm] = await tx
            .insert(insuranceTerms)
            .values({
              id: termId,
              policyId,
              startDate: term.startDate,
              endDate: term.endDate,
              policyNumber: term.policyNumber ?? null,
              coverageDescription: term.coverageDescription ?? null,
              deductibleAmount: term.deductibleAmount ?? null,
              coverageLimit: term.coverageLimit ?? null,
              agentName: term.agentName ?? null,
              agentPhone: term.agentPhone ?? null,
              agentEmail: term.agentEmail ?? null,
              totalCost: term.totalCost ?? null,
              monthlyCost: term.monthlyCost ?? null,
              premiumFrequency: term.premiumFrequency ?? null,
              paymentAmount: term.paymentAmount ?? null,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          if (!insertedTerm) throw new Error('Term insert returned no row');

          insertedTerms.push(insertedTerm);

          await this.insertJunctionRows(
            tx,
            { termId, ownerId: userId },
            term.vehicleCoverage.vehicleIds
          );
          for (const vid of term.vehicleCoverage.vehicleIds) {
            termCoverage.push({ termId, vehicleId: vid });
          }
        }

        return {
          ...policy,
          terms: insertedTerms,
          termVehicleCoverage: termCoverage,
          vehicleIds: [...new Set(termCoverage.map((tc) => tc.vehicleId))],
        };
      });
    } catch (error) {
      if (
        error instanceof NotFoundError ||
        error instanceof ValidationError ||
        error instanceof ConflictError
      ) {
        throw error;
      }
      logger.error('Failed to create insurance policy', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to create insurance policy');
    }
  }

  async findById(id: string): Promise<InsurancePolicyWithVehicles | null> {
    const rows = await this.db
      .select({
        policy: insurancePolicies,
        term: insuranceTerms,
        link: { termId: insuranceTermVehicles.termId, vehicleId: insuranceTermVehicles.vehicleId },
      })
      .from(insurancePolicies)
      .leftJoin(insuranceTerms, eq(insuranceTerms.policyId, insurancePolicies.id))
      .leftJoin(insuranceTermVehicles, eq(insuranceTermVehicles.termId, insuranceTerms.id))
      .where(eq(insurancePolicies.id, id))
      .orderBy(
        desc(insuranceTerms.endDate),
        desc(insertionOrder(insuranceTerms, insuranceTerms.id)),
        insuranceTermVehicleSelectionOrder
      );
    const policy = rows[0]?.policy;
    if (!policy) return null;
    const terms = new Map<string, InsuranceTerm>();
    const termVehicleCoverage: TermCoverageRow[] = [];
    for (const { term, link } of rows) {
      if (term && !terms.has(term.id)) terms.set(term.id, term);
      if (link) termVehicleCoverage.push(link);
    }
    const vehicleIds = [...new Set(termVehicleCoverage.map((tc) => tc.vehicleId))];
    return { ...policy, terms: [...terms.values()], termVehicleCoverage, vehicleIds };
  }

  async findByUserId(userId: string): Promise<InsurancePolicyWithVehicles[]> {
    try {
      const policies = await this.db
        .select()
        .from(insurancePolicies)
        .where(eq(insurancePolicies.userId, userId));

      return this.attachTermsAndCoverage(policies);
    } catch (error) {
      logger.error('Error finding insurance policies for user', { error });
      throw new DatabaseError('Failed to find insurance policies for user');
    }
  }

  async findByVehicleId(vehicleId: string): Promise<InsurancePolicyWithVehicles[]> {
    try {
      const result = await this.db
        .select({ policy: insurancePolicies })
        .from(insurancePolicies)
        .innerJoin(insuranceTerms, eq(insurancePolicies.id, insuranceTerms.policyId))
        .innerJoin(insuranceTermVehicles, eq(insuranceTerms.id, insuranceTermVehicles.termId))
        .where(eq(insuranceTermVehicles.vehicleId, vehicleId))
        .groupBy(insurancePolicies.id);

      const policies = result.map((r) => r.policy);
      return this.attachTermsAndCoverage(policies);
    } catch (error) {
      logger.error('Error finding insurance policies for vehicle', { vehicleId, error });
      throw new DatabaseError('Failed to find insurance policies for vehicle');
    }
  }

  async update(
    id: string,
    data: UpdatePolicyData,
    userId: string
  ): Promise<InsurancePolicyWithVehicles> {
    try {
      const updated = await this.db.transaction(async (tx) => {
        await lockAll(tx, policyWriteLocks(userId, id));
        const existing = await tx
          .select()
          .from(insurancePolicies)
          .where(ownedPolicy(id, userId))
          .limit(1);

        if (existing.length === 0) {
          throw new NotFoundError('Insurance policy');
        }

        const fields: Record<string, unknown> = { updatedAt: new Date() };
        if (data.company !== undefined) fields.company = data.company;
        if (data.notes !== undefined) fields.notes = data.notes;
        if (data.isActive !== undefined) fields.isActive = data.isActive;

        const updatedResult = await tx
          .update(insurancePolicies)
          .set(fields)
          .where(ownedPolicy(id, userId))
          .returning();

        return updatedResult[0];
      });
      const coverage = await this.fetchTermsAndCoverage(this.db, id);
      return { ...updated, ...coverage };
    } catch (error) {
      if (error instanceof NotFoundError) throw error;
      logger.error('Failed to update insurance policy', {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to update insurance policy');
    }
  }

  async delete(id: string, userId: string): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        const existing = await tx
          .select()
          .from(insurancePolicies)
          .where(ownedPolicy(id, userId))
          .limit(1);

        if (existing.length === 0) {
          throw new NotFoundError('Insurance policy');
        }

        await tx.delete(insurancePolicies).where(ownedPolicy(id, userId));
      });
    } catch (error) {
      if (error instanceof NotFoundError) throw error;
      logger.error('Failed to delete insurance policy', {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to delete insurance policy');
    }
  }

  async deleteWithChildren(id: string, userId: string): Promise<RemovedFiles | null> {
    const rows = await unlessRolledBack('policy delete', () =>
      writeUnderLocks<Record<string, unknown>>(
        this.db,
        policyWriteLocks(userId, id),
        policyDeleteStatement(id, userId)
      )
    );
    const removed = rows && decodeWrite(rows);
    return removed?.ok ? { refs: removed.refs, providers: removed.providers } : null;
  }

  async addTerm(
    policyId: string,
    term: CreateTermInput,
    userId: string,
    timeZone?: string
  ): Promise<InsurancePolicyWithVehicles & { newTermId: string }> {
    try {
      const termId = createId();
      await this.db.transaction(async (tx) => {
        await requireVehiclesOwner(term.vehicleCoverage.vehicleIds, userId, tx);
        const existing = await tx
          .select()
          .from(insurancePolicies)
          .where(ownedPolicy(policyId, userId))
          .limit(1);

        if (existing.length === 0) {
          throw new NotFoundError('Insurance policy');
        }

        await this.assertTermFits(tx, policyId, {
          startDate: term.startDate,
          endDate: term.endDate,
          vehicleIds: term.vehicleCoverage.vehicleIds,
          timeZone,
        });

        const now = new Date();
        await tx.insert(insuranceTerms).values({
          id: termId,
          policyId,
          startDate: term.startDate,
          endDate: term.endDate,
          policyNumber: term.policyNumber ?? null,
          coverageDescription: term.coverageDescription ?? null,
          deductibleAmount: term.deductibleAmount ?? null,
          coverageLimit: term.coverageLimit ?? null,
          agentName: term.agentName ?? null,
          agentPhone: term.agentPhone ?? null,
          agentEmail: term.agentEmail ?? null,
          totalCost: term.totalCost ?? null,
          monthlyCost: term.monthlyCost ?? null,
          premiumFrequency: term.premiumFrequency ?? null,
          paymentAmount: term.paymentAmount ?? null,
          createdAt: now,
          updatedAt: now,
        });

        await this.insertJunctionRows(
          tx,
          { termId, ownerId: userId },
          term.vehicleCoverage.vehicleIds
        );

        await tx
          .update(insurancePolicies)
          .set({ updatedAt: now })
          .where(eq(insurancePolicies.id, policyId));
      });

      const updatedPolicy = await this.db
        .select()
        .from(insurancePolicies)
        .where(eq(insurancePolicies.id, policyId))
        .limit(1);

      const coverage = await this.fetchTermsAndCoverage(this.db, policyId);

      return { ...updatedPolicy[0], ...coverage, newTermId: termId };
    } catch (error) {
      if (
        error instanceof NotFoundError ||
        error instanceof ValidationError ||
        error instanceof ConflictError
      ) {
        throw error;
      }
      logger.error('Failed to add term to insurance policy', {
        policyId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to add term to insurance policy');
    }
  }

  async updateTerm(
    policyId: string,
    termId: string,
    updates: UpdateTermInput,
    userId: string,
    timeZone?: string
  ): Promise<InsurancePolicyWithVehicles> {
    try {
      const { vehicleCoverage, ...termFields } = updates;
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Term update requires field-by-field mapping and junction management
      await this.db.transaction(async (tx) => {
        if (vehicleCoverage) {
          await requireVehiclesOwner(vehicleCoverage.vehicleIds, userId, tx);
        }
        const existing = await tx
          .select()
          .from(insurancePolicies)
          .where(ownedPolicy(policyId, userId))
          .limit(1);

        if (existing.length === 0) {
          throw new NotFoundError('Insurance policy');
        }

        const termRows = await tx
          .select()
          .from(insuranceTerms)
          .where(and(eq(insuranceTerms.id, termId), eq(insuranceTerms.policyId, policyId)))
          .limit(1);

        const storedTerm = termRows[0];
        if (!storedTerm) {
          throw new NotFoundError('Term');
        }
        const now = notBefore(existing[0]?.updatedAt, storedTerm.updatedAt);
        const archivedCovered = await tx
          .select({ id: vehicles.id })
          .from(insuranceTermVehicles)
          .innerJoin(vehicles, eq(vehicles.id, insuranceTermVehicles.vehicleId))
          .where(and(eq(insuranceTermVehicles.termId, termId), isNotNull(vehicles.archivedAt)))
          .limit(1);
        if (archivedCovered.length > 0) throw new ValidationError(ARCHIVED_CAR_MESSAGE);

        const nextStartDate = termFields.startDate ?? storedTerm.startDate;
        const nextEndDate = termFields.endDate ?? storedTerm.endDate;
        if (nextEndDate <= nextStartDate) {
          throw new ValidationError('End date must be after start date');
        }
        if (
          termFields.startDate !== undefined ||
          termFields.endDate !== undefined ||
          vehicleCoverage
        ) {
          const vehicleIds =
            vehicleCoverage?.vehicleIds ??
            (
              await tx
                .select({ vehicleId: insuranceTermVehicles.vehicleId })
                .from(insuranceTermVehicles)
                .where(eq(insuranceTermVehicles.termId, termId))
            ).map((row) => row.vehicleId);
          await this.assertTermFits(
            tx,
            policyId,
            { startDate: nextStartDate, endDate: nextEndDate, vehicleIds, timeZone },
            termId
          );
        }

        const setFields: Record<string, unknown> = { updatedAt: now };
        if (termFields.startDate !== undefined) setFields.startDate = termFields.startDate;
        if (termFields.endDate !== undefined) setFields.endDate = termFields.endDate;
        if (termFields.policyNumber !== undefined) setFields.policyNumber = termFields.policyNumber;
        if (termFields.coverageDescription !== undefined)
          setFields.coverageDescription = termFields.coverageDescription;
        if (termFields.deductibleAmount !== undefined)
          setFields.deductibleAmount = termFields.deductibleAmount;
        if (termFields.coverageLimit !== undefined)
          setFields.coverageLimit = termFields.coverageLimit;
        if (termFields.agentName !== undefined) setFields.agentName = termFields.agentName;
        if (termFields.agentPhone !== undefined) setFields.agentPhone = termFields.agentPhone;
        if (termFields.agentEmail !== undefined) setFields.agentEmail = termFields.agentEmail;
        if (termFields.totalCost !== undefined) setFields.totalCost = termFields.totalCost;
        if (termFields.monthlyCost !== undefined) setFields.monthlyCost = termFields.monthlyCost;
        if (termFields.premiumFrequency !== undefined)
          setFields.premiumFrequency = termFields.premiumFrequency;
        if (termFields.paymentAmount !== undefined)
          setFields.paymentAmount = termFields.paymentAmount;

        const covered = vehicleCoverage
          ? ownsCars(vehicleCoverage.vehicleIds, userId)
          : ownsCoveredCars(termId, userId);
        const saved = await tx
          .update(insuranceTerms)
          .set(setFields)
          .where(and(eq(insuranceTerms.id, termId), covered))
          .returning({ id: insuranceTerms.id });
        if (saved.length === 0) {
          const [still] = await tx
            .select({ id: insuranceTerms.id })
            .from(insuranceTerms)
            .where(eq(insuranceTerms.id, termId));
          throw still ? carChangedHands() : new NotFoundError('Term');
        }

        if (vehicleCoverage) {
          await unlinkTermCars(tx, termId, vehicleCoverage.vehicleIds);
          await this.insertJunctionRows(
            tx,
            { termId, ownerId: userId },
            vehicleCoverage.vehicleIds
          );
        }

        await tx
          .update(insurancePolicies)
          .set({ updatedAt: now })
          .where(eq(insurancePolicies.id, policyId));
      });

      const updatedPolicy = await this.db
        .select()
        .from(insurancePolicies)
        .where(eq(insurancePolicies.id, policyId))
        .limit(1);

      const coverage = await this.fetchTermsAndCoverage(this.db, policyId);

      return { ...updatedPolicy[0], ...coverage };
    } catch (error) {
      if (
        error instanceof NotFoundError ||
        error instanceof ValidationError ||
        error instanceof ConflictError
      ) {
        throw error;
      }
      logger.error('Failed to update term in insurance policy', {
        policyId,
        termId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to update term in insurance policy');
    }
  }

  async repriceTermPremium(
    stamps: { policy: Date | null; term: Date | null },
    target: { policyId: string; ownerId: string },
    repair: PremiumRepair,
    stale: () => Error
  ): Promise<void> {
    const { policyId, ownerId } = target;
    const { termId } = repair;
    const archived = await this.db
      .select({ id: vehicles.id })
      .from(insuranceTermVehicles)
      .innerJoin(vehicles, eq(vehicles.id, insuranceTermVehicles.vehicleId))
      .where(and(eq(insuranceTermVehicles.termId, termId), isNotNull(vehicles.archivedAt)))
      .limit(1);
    if (archived.length > 0) throw new ValidationError(ARCHIVED_CAR_MESSAGE);
    const now = notBefore(stamps.policy, stamps.term);
    for (const share of repair.shares) {
      const repriced = await this.db
        .update(expenses)
        .set({
          expenseAmount: share.recalculated,
          groupTotal: share.groupTotal === null ? null : repair.recalculated,
          updatedAt: now,
        })
        .where(
          and(
            eq(expenses.sourceType, 'insurance_term'),
            eq(expenses.sourceId, termId),
            eq(expenses.vehicleId, share.vehicleId),
            eq(expenses.userId, ownerId),
            eq(expenses.expenseAmount, share.stored)
          )
        )
        .returning({ id: expenses.id });
      if (repriced.length !== 1) throw stale();
      await this.db
        .update(insuranceTermVehicles)
        .set({ premiumAmount: share.recalculated })
        .where(
          and(
            eq(insuranceTermVehicles.termId, termId),
            eq(insuranceTermVehicles.vehicleId, share.vehicleId)
          )
        );
    }
    const saved = await this.db
      .update(insuranceTerms)
      .set({ premiumTotal: repair.recalculated, updatedAt: now })
      .where(
        and(
          eq(insuranceTerms.id, termId),
          eq(insuranceTerms.policyId, policyId),
          ownsCoveredCars(termId, ownerId)
        )
      )
      .returning({ id: insuranceTerms.id });
    if (saved.length !== 1) throw stale();
    await this.db
      .update(insurancePolicies)
      .set({ updatedAt: now })
      .where(ownedPolicy(policyId, ownerId));
  }

  async deleteTerm(
    policyId: string,
    termId: string,
    userId: string
  ): Promise<InsurancePolicyWithVehicles> {
    try {
      const updatedPolicy = await this.db.transaction(async (tx) => {
        const existing = await tx
          .select()
          .from(insurancePolicies)
          .where(ownedPolicy(policyId, userId))
          .limit(1);

        if (existing.length === 0) {
          throw new NotFoundError('Insurance policy');
        }

        const termRows = await tx
          .select()
          .from(insuranceTerms)
          .where(and(eq(insuranceTerms.id, termId), eq(insuranceTerms.policyId, policyId)))
          .limit(1);

        if (termRows.length === 0) {
          throw new NotFoundError('Term');
        }

        await tx.delete(insuranceTerms).where(eq(insuranceTerms.id, termId));

        await tx
          .update(insurancePolicies)
          .set({ updatedAt: new Date() })
          .where(eq(insurancePolicies.id, policyId));

        const [policy] = await tx
          .select()
          .from(insurancePolicies)
          .where(eq(insurancePolicies.id, policyId))
          .limit(1);
        return policy;
      });
      const coverage = await this.fetchTermsAndCoverage(this.db, policyId);
      return { ...updatedPolicy, ...coverage };
    } catch (error) {
      if (error instanceof NotFoundError) throw error;
      logger.error('Failed to delete term from insurance policy', {
        policyId,
        termId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to delete term from insurance policy');
    }
  }
}
