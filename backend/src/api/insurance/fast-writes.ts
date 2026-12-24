import { and, type Column, eq, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { appContext } from '../../app-context';
import { aliasedColumns, decodeAliased, rawAll } from '../../db/dialect';
import {
  type LockTarget,
  lockTargets,
  ownerCurrency,
  ownsCar,
  vehicleRow,
  writeUnderLocks,
} from '../../db/row-locks';
import { type InsuranceClaim, insuranceClaims, photos, users, vehicles } from '../../db/schema';
import { deleteStoredPhotoObjects } from '../photos/photo-service';
import { DEFAULT_CURRENCY } from '../settings/repository';
import type { LoadedPolicy } from './access';
import { claimPatch } from './claims-repository';
import { assembleItems, type FullPolicy, type Item } from './read';
import { mergeItems } from './write-model';
import type { Plan } from './write-plan';
import { unlessRolledBack } from './write-rollback';
import {
  assignments,
  decodeWrite,
  ownPolicy,
  photosDeleteStatement,
  policyLock,
  type WriteGuard,
  writeStatement,
} from './write-statement';

export function currencyOf(items: readonly Item[], userId: string): string {
  const row = items.find((item) => item.kind === 'cur' && item.row.userId === userId)?.row;
  return (row?.currencyUnit as string | null | undefined) ?? DEFAULT_CURRENCY;
}

const POSTGRES_BIND_LIMIT = 65_535;

function fitsOneStatement(statement: SQL): boolean {
  return new PgDialect().sqlToQuery(statement).params.length <= POSTGRES_BIND_LIMIT;
}

function writeLocks(plan: Plan, policyId: string | undefined): LockTarget[] {
  const cars = lockTargets('share', [...new Set(plan.activeCars)].sort().map(vehicleRow));
  return policyId ? [...cars, policyLock(policyId)] : cars;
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
  if (!fitsOneStatement(statement)) return null;
  const rows = await unlessRolledBack('policy write', () =>
    writeUnderLocks<Record<string, unknown>>(
      appContext().asyncDb,
      writeLocks(plan, guard.policyId),
      statement
    )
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

async function removeStoredFiles(rows: Record<string, unknown>[], userId: string) {
  const result = decodeWrite(rows);
  if (!result.ok) return false;
  await deleteStoredPhotoObjects(result.refs, userId, result.providers);
  return true;
}

export async function deleteClaimInOneStatement(
  policyId: string,
  claimId: string,
  userId: string
): Promise<boolean> {
  const ctes = sql`gone as (delete from ${insuranceClaims} where ${insuranceClaims.id} = ${claimId} and ${insuranceClaims.policyId} in (${ownPolicy(policyId, userId)}) returning ${insuranceClaims.id} as id),
    photo_gone as (delete from ${photos} where ${photos.entityType} = 'insurance_claim' and ${photos.entityId} in (select id from gone) returning ${photos.id} as id)`;
  const rows = await unlessRolledBack('claim delete', () =>
    rawAll<Record<string, unknown>>(appContext().asyncDb, photosDeleteStatement(ctes, userId))
  );
  return rows !== null && removeStoredFiles(rows, userId);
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
  const rows = await unlessRolledBack('claim update', () =>
    rawAll<Record<string, unknown>>(
      appContext().asyncDb,
      sql`update ${insuranceClaims} set ${set} where ${where} returning ${aliasedColumns(insuranceClaims, 'c')}`
    )
  );
  const [row] = rows ?? [];
  return row ? decodeAliased<InsuranceClaim>(insuranceClaims, row, 'c') : null;
}
