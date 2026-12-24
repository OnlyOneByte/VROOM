import { and, type Column, eq, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { appContext } from '../../app-context';
import { aliasedColumns, decodeAliased } from '../../db/dialect';
import { ownerCurrency, writeUnderLocks } from '../../db/row-locks';
import { type InsuranceClaim, insuranceClaims, photos } from '../../db/schema';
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
  policyWriteLocks,
  usableCar,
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

export function planned<T>(plan: () => T | null): T | null {
  try {
    return plan();
  } catch {
    return null;
  }
}

export async function applyPlan(
  plan: Plan,
  guard: Omit<WriteGuard, 'activeCars' | 'unarchivedCoverOf' | 'coverWithin'>,
  snapshot: readonly Item[]
): Promise<FullPolicy | null> {
  const statement = writeStatement(plan.changes, {
    ...guard,
    activeCars: plan.activeCars,
    unarchivedCoverOf: plan.unarchivedCoverOf,
    coverWithin: plan.coverWithin,
  });
  const cars = [...plan.activeCars, ...(plan.coverWithin?.cars ?? [])];
  if (!fitsOneStatement(statement)) return null;
  const rows = await unlessRolledBack('policy write', () =>
    writeUnderLocks<Record<string, unknown>>(
      appContext().asyncDb,
      policyWriteLocks(guard.userId, guard.policyId, cars, plan.lockedTerms),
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
    writeUnderLocks<Record<string, unknown>>(
      appContext().asyncDb,
      policyWriteLocks(userId, policyId),
      photosDeleteStatement(ctes, userId)
    )
  );
  return rows !== null && removeStoredFiles(rows, userId);
}

function sameRef(column: Column, value: string | null): SQL {
  return value === null ? sql`${column} is null` : sql`${column} = ${value}`;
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
    writeUnderLocks<Record<string, unknown>>(
      appContext().asyncDb,
      policyWriteLocks(userId, loaded.policy.id, edit.checkCar ? [edit.checkCar] : []),
      sql`update ${insuranceClaims} set ${set} where ${where} returning ${aliasedColumns(insuranceClaims, 'c')}`
    )
  );
  const [row] = rows ?? [];
  return row ? decodeAliased<InsuranceClaim>(insuranceClaims, row, 'c') : null;
}
