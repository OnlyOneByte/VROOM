import { and, type Column, eq, type SQL, sql } from 'drizzle-orm';
import { appContext, repos } from '../../app-context';
import { aliasedColumns, decodeAliased, rawAll } from '../../db/dialect';
import { ownerCurrency, ownsCar } from '../../db/row-locks';
import {
  expenses,
  type InsuranceClaim,
  insuranceClaims,
  insurancePolicies,
  insuranceTerms,
  photos,
  users,
  vehicles,
} from '../../db/schema';
import { logger } from '../../utils/logger';
import { deleteStoredPhotoObjects } from '../photos/photo-service';
import { DEFAULT_CURRENCY } from '../settings/repository';
import type { LoadedPolicy } from './access';
import { claimPatch } from './claims-repository';
import { assembleItems, type FullPolicy, type Item } from './read';
import { mergeItems } from './write-model';
import type { Plan } from './write-plan';
import {
  assignments,
  decodeWrite,
  list,
  photosGone,
  type WriteGuard,
  writeStatement,
} from './write-statement';

export function currencyOf(items: readonly Item[], userId: string): string {
  const row = items.find((item) => item.kind === 'cur' && item.row.userId === userId)?.row;
  return (row?.currencyUnit as string | null | undefined) ?? DEFAULT_CURRENCY;
}

async function safely<T>(what: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (error) {
    logger.warn(`One-statement ${what} failed, using the transaction path`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export function planned<T>(plan: () => T | null): T | null {
  try {
    return plan();
  } catch {
    return null;
  }
}

export async function applyPlan(
  plan: Plan,
  guard: Omit<WriteGuard, 'activeCars' | 'unarchivedCoverOf'>,
  snapshot: readonly Item[]
): Promise<FullPolicy | null> {
  const statement = writeStatement(plan.changes, {
    ...guard,
    activeCars: plan.activeCars,
    unarchivedCoverOf: plan.unarchivedCoverOf,
  });
  const rows = await safely('policy write', () =>
    rawAll<Record<string, unknown>>(appContext().asyncDb, statement)
  );
  const result = rows && decodeWrite(rows);
  if (!result?.ok) return null;
  await deleteStoredPhotoObjects(result.refs, guard.userId, result.providers);
  return assembleItems(mergeItems(snapshot, result.items, plan.changes)).policies[0] ?? null;
}

export function snapshotGuard(loaded: LoadedPolicy, userId: string, currency: boolean) {
  return {
    userId,
    policyId: loaded.policy.id,
    fingerprint: loaded.fingerprint,
    currency: currency ? currencyOf(loaded.items, userId) : undefined,
  };
}

function photosDeleteStatement(ctes: SQL, userId: string): SQL {
  return sql`with ${ctes} select ${list('ok')} from gone union all ${sql.join(photosGone(userId, sql`select id from photo_gone`), sql` union all `)}`;
}

async function removeStoredFiles(rows: Record<string, unknown>[] | null, userId: string) {
  if (!rows) return false;
  const result = decodeWrite(rows);
  if (!result.ok) return false;
  await deleteStoredPhotoObjects(result.refs, userId, result.providers);
  return true;
}

function ownPolicy(policyId: string, userId: string): SQL {
  return sql`select ${insurancePolicies.id} as id from ${insurancePolicies} where ${insurancePolicies.id} = ${policyId} and ${insurancePolicies.userId} = ${userId}`;
}

export async function deletePolicyInOneStatement(
  policyId: string,
  userId: string
): Promise<boolean> {
  const ctes = sql`own as (${ownPolicy(policyId, userId)}),
    terms as (select ${insuranceTerms.id} as id from ${insuranceTerms} where ${insuranceTerms.policyId} in (select id from own)),
    claims as (select ${insuranceClaims.id} as id from ${insuranceClaims} where ${insuranceClaims.policyId} in (select id from own)),
    exp_gone as (delete from ${expenses} where ${expenses.sourceType} = 'insurance_term' and ${expenses.sourceId} in (select id from terms) and ${expenses.userId} = ${userId} returning ${expenses.id} as id),
    owners as (select 'insurance_policy' as kind, id from own union all select 'insurance_claim', id from claims union all select 'expense', id from exp_gone),
    photo_gone as (delete from ${photos} where (${photos.entityType}, ${photos.entityId}) in (select kind, id from owners) returning ${photos.id} as id),
    gone as (delete from ${insurancePolicies} where ${insurancePolicies.id} in (select id from own) returning ${insurancePolicies.id})`;
  const rows = await repos().insurancePolicies.delete(
    policyId,
    userId,
    photosDeleteStatement(ctes, userId)
  );
  return removeStoredFiles(rows, userId);
}

export async function deleteClaimInOneStatement(
  policyId: string,
  claimId: string,
  userId: string
): Promise<boolean> {
  const ctes = sql`gone as (delete from ${insuranceClaims} where ${insuranceClaims.id} = ${claimId} and ${insuranceClaims.policyId} in (${ownPolicy(policyId, userId)}) returning ${insuranceClaims.id} as id),
    photo_gone as (delete from ${photos} where ${photos.entityType} = 'insurance_claim' and ${photos.entityId} in (select id from gone) returning ${photos.id} as id)`;
  const rows = await safely('claim delete', () =>
    rawAll<Record<string, unknown>>(appContext().asyncDb, photosDeleteStatement(ctes, userId))
  );
  return removeStoredFiles(rows, userId);
}

function sameRef(column: Column, value: string | null): SQL {
  return value === null ? sql`${column} is null` : sql`${column} = ${value}`;
}

function usableCar(vehicleId: string, userId: string): SQL {
  return sql`${ownsCar(vehicleId, userId)} and exists (select 1 from ${vehicles} inner join ${users} on ${users.id} = ${vehicles.userId} where ${vehicles.id} = ${vehicleId} and ${vehicles.archivedAt} is null and ${users.disabledAt} is null)`;
}

export interface ClaimEdit {
  loaded: LoadedPolicy;
  existing: InsuranceClaim;
  updates: Parameters<typeof claimPatch>[0];
  checkCar: string | null;
  userId: string;
}

export async function updateClaimInOneStatement(edit: ClaimEdit): Promise<InsuranceClaim | null> {
  const { loaded, existing, userId } = edit;
  const patch = claimPatch(edit.updates);
  const set = assignments(insuranceClaims, patch);
  const where = and(
    eq(insuranceClaims.id, existing.id),
    eq(insuranceClaims.policyId, loaded.policy.id),
    sql`exists (${ownPolicy(loaded.policy.id, userId)})`,
    sameRef(insuranceClaims.vehicleId, existing.vehicleId),
    sameRef(insuranceClaims.termId, existing.termId),
    sql`${ownerCurrency(userId, DEFAULT_CURRENCY)} = ${currencyOf(loaded.items, userId)}`,
    edit.checkCar ? usableCar(edit.checkCar, userId) : undefined
  );
  const rows = await safely('claim update', () =>
    rawAll<Record<string, unknown>>(
      appContext().asyncDb,
      sql`update ${insuranceClaims} set ${set} where ${where} returning ${aliasedColumns(insuranceClaims, 'c')}`
    )
  );
  const [row] = rows ?? [];
  return row ? decodeAliased<InsuranceClaim>(insuranceClaims, row, 'c') : null;
}
