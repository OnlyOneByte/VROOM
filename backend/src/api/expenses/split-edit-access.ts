import type { Context } from 'hono';
import { repos } from '../../app-context';
import type { Expense } from '../../db/schema';
import { ExpenseChangedError, ValidationError } from '../../errors';
import { requireCan } from '../../permissions/authorize';
import { loadResolver, vehicleResources } from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import { accessFrom, isFinancialExpense, writesFinancials } from '../../utils/vehicle-access';
import { latestOf } from './updated-at';

export async function assertFinancingSourceValid(
  sourceType: string | null | undefined,
  sourceId: string | null | undefined,
  vehicleId: string
): Promise<void> {
  if (sourceType !== 'financing') return;
  const financing = await repos().financing.findByVehicleId(vehicleId);
  if (!financing?.isActive) {
    throw new ValidationError('Vehicle has no active financing');
  }
  if (sourceId !== financing.id) {
    throw new ValidationError('Source ID does not match the active financing record');
  }
}

export async function assertSplitFinancingSourceValid(
  sourceType: string | null | undefined,
  sourceId: string | null | undefined,
  vehicleIds: readonly string[]
): Promise<void> {
  if (sourceType !== 'financing') return;
  for (const vehicleId of vehicleIds) {
    await assertFinancingSourceValid(sourceType, sourceId, vehicleId);
  }
}

export interface SplitEdit {
  ownerId: string;
  vehicleIds: readonly string[];
  writesFinancials: boolean;
}

function legResource(vehicleId: string, entryCreatedBy: string | null): Resource {
  return { kind: 'vehicle', vehicleId, entryCreatedBy };
}

function groupAuthor(legs: readonly Expense[], ownerId: string): string | null {
  const [only, ...others] = [...new Set(legs.map((leg) => leg.createdBy))];
  return others.length === 0 ? (only ?? ownerId) : null;
}

async function mayWriteEveryLeg(
  c: Context,
  edit: SplitEdit,
  legs: readonly Expense[]
): Promise<boolean> {
  const resolver = await loadResolver(c, vehicleResources(legs.map((leg) => leg.vehicleId)));
  const author = groupAuthor(legs, edit.ownerId);
  return legs.every((leg) => {
    const access = accessFrom(resolver, leg.vehicleId, c.get('user').id);
    return (
      access !== null &&
      access.ownerId === edit.ownerId &&
      resolver.can('vehicle.expense.write', legResource(leg.vehicleId, author)).allow &&
      (!isFinancialExpense(leg) || (writesFinancials(access) && edit.writesFinancials))
    );
  });
}

async function sourceFitsNewCars(edit: SplitEdit, template: Expense): Promise<boolean> {
  if (template.sourceType === 'insurance_term') return false;
  try {
    await assertSplitFinancingSourceValid(template.sourceType, template.sourceId, edit.vehicleIds);
    return true;
  } catch (error) {
    if (error instanceof ValidationError) return false;
    throw error;
  }
}

export function authorizeLockedLegs(c: Context, edit: SplitEdit) {
  const kept = new Set(edit.vehicleIds);
  return async (legs: readonly Expense[]): Promise<void> => {
    const [template] = legs;
    const changed = new ExpenseChangedError(latestOf(legs.map((leg) => leg.updatedAt)));
    if (!template) throw changed;
    if (!(await mayWriteEveryLeg(c, edit, legs))) throw changed;
    for (const leg of legs.filter((row) => !kept.has(row.vehicleId))) {
      requireCan(
        c,
        'vehicle.expense.delete',
        legResource(leg.vehicleId, leg.createdBy ?? edit.ownerId)
      );
    }
    if (!(await sourceFitsNewCars(edit, template))) throw changed;
  };
}
