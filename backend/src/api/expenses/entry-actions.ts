import type { Context } from 'hono';
import { ScopeNotLoadedError } from '../../errors';
import { authoredBy, type EntryActions } from '../../permissions/authorize';
import type { LoadingResolver } from '../../permissions/resolve';
import { accessFrom, isFinancialExpense } from '../../utils/vehicle-access';

interface Classified {
  sourceType: string | null;
  category: string;
}

export interface ExpenseRow extends Classified {
  vehicleId: string;
  userId: string;
  createdBy: string | null;
  groupId: string | null;
}

export interface SplitGroupInfo extends Classified {
  vehicleIds: string[];
  ownerId: string;
  authors: (string | null)[];
}

const WRITE = 'vehicle.expense.write';
const DELETE = 'vehicle.expense.delete';

function loadedResolver(c: Context): LoadingResolver {
  const resolver = c.get('resolver');
  if (!resolver) throw new ScopeNotLoadedError('request');
  return resolver;
}

function allowedOn(
  c: Context,
  permission: string,
  vehicleIds: readonly string[],
  author: string | null,
  entry: Classified
): boolean {
  const resolver = loadedResolver(c);
  const userId = c.get('user').id;
  return (
    vehicleIds.length > 0 &&
    vehicleIds.every((vehicleId) => {
      const resource = { kind: 'vehicle' as const, vehicleId, entryCreatedBy: author };
      if (!resolver.can(permission, resource).allow) return false;
      const access = accessFrom(resolver, vehicleId, userId);
      return access !== null && (access.financials.write || !isFinancialExpense(entry));
    })
  );
}

export function splitAuthor(group: Pick<SplitGroupInfo, 'authors' | 'ownerId'>): string | null {
  const [only, ...others] = group.authors;
  return others.length === 0 ? (only ?? group.ownerId) : null;
}

export function splitActions(c: Context, group: SplitGroupInfo): (leg: ExpenseRow) => EntryActions {
  const author = splitAuthor(group);
  const canDelete = allowedOn(c, DELETE, group.vehicleIds, author, group);
  if (group.sourceType === 'insurance_term') {
    return (leg) => ({
      canEdit: allowedOn(c, WRITE, [leg.vehicleId], leg.createdBy ?? leg.userId, leg),
      canDelete,
      canEditLocation: false,
    });
  }
  const canEdit = allowedOn(c, WRITE, group.vehicleIds, author, group);
  return () => ({ canEdit, canDelete, canEditLocation: false });
}

export function rowActions(c: Context, row: ExpenseRow): EntryActions | null {
  const owner = row.userId === c.get('user').id;
  if (row.groupId && !owner) return null;
  const author = row.createdBy ?? row.userId;
  const canEdit = allowedOn(c, WRITE, [row.vehicleId], author, row);
  return {
    canEdit,
    canDelete: allowedOn(c, DELETE, [row.vehicleId], author, row),
    canEditLocation: canEdit && authoredBy(row, c.get('user').id),
  };
}

export function ownRowActions(c: Context): EntryActions {
  const resolver = loadedResolver(c);
  const account = { kind: 'account' as const, userId: c.get('user').id };
  const can = (permission: string) => resolver.can(permission, account).allow;
  return { canEdit: can(WRITE), canDelete: can(DELETE), canEditLocation: can(WRITE) };
}
