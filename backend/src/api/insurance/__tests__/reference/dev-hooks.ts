import { appContext, repos } from '../../../../app-context';
import { CONFIG } from '../../../../config';
import { AppError, ConflictError, ValidationError } from '../../../../errors';
import { termBillingMonths } from '../../../../utils/calculations';
import { codedMessage } from '../../../../utils/coded-messages';
import { logger } from '../../../../utils/logger';
import { deleteStoredPhotoObjects, storedPhotoObjects } from '../../../photos/photo-service';
import type { TermCoverageRow } from '../../repository';
import { type TermSplit, termSplitKey } from './dev-term-split';

export function vehicleIdsForTerm(
  termVehicleCoverage: readonly TermCoverageRow[],
  termId: string
): string[] {
  return termVehicleCoverage.filter((tc) => tc.termId === termId).map((tc) => tc.vehicleId);
}

interface TermExpenseParams {
  termId: string;
  vehicleIds: string[];
  totalCost: number;
  startDate: Date;
  monthlyCost?: number | null;
  endDate?: Date | null;
  carrier?: string;
  userId: string;
  splitConfig?: TermSplit;
  timeZone?: string;
  premium?: number;
}

export function effectiveTermCost(params: {
  totalCost: number;
  monthlyCost?: number | null;
  startDate: Date;
  endDate?: Date | null;
  timeZone?: string;
}): number {
  if (params.totalCost > 0) return params.totalCost;
  if (params.monthlyCost != null && params.monthlyCost > 0 && params.endDate) {
    return (
      params.monthlyCost * termBillingMonths(params.startDate, params.endDate, params.timeZone)
    );
  }
  return 0;
}

function termPremium(params: TermExpenseParams): number {
  return params.premium ?? effectiveTermCost(params);
}

const MAX_TERM_PREMIUM = CONFIG.validation.expense.maxAmount;

export function assertTermPremiumWithinCap(
  params: Parameters<typeof effectiveTermCost>[0],
  scale: number
): void {
  if (effectiveTermCost(params) > MAX_TERM_PREMIUM * scale) {
    const { message, messageCode, values } = codedMessage('TERM_PREMIUM_TOO_HIGH', {
      max: MAX_TERM_PREMIUM,
    });
    throw new ValidationError(message, { messageCode, values });
  }
}

function createPremiumExpenses(params: TermExpenseParams, totalCost: number) {
  const { termId, vehicleIds, startDate, carrier, userId } = params;
  const description = carrier ? `Insurance premium, ${carrier}` : 'Insurance premium';
  return repos().expenses.createSplitExpense(
    {
      splitConfig: params.splitConfig ?? { method: 'even', vehicleIds },
      category: 'financial',
      tags: ['insurance'],
      date: startDate,
      description,
      totalAmount: totalCost,
      sourceType: 'insurance_term',
      sourceId: termId,
    },
    { ownerId: userId, createdBy: null }
  );
}

export type PhotoObjects = Awaited<ReturnType<typeof storedPhotoObjects>>;

export async function insuranceWrite<T>(
  userId: string,
  scale: number | undefined,
  write: (removedPhotos: PhotoObjects) => Promise<T>
): Promise<T> {
  const removedPhotos: PhotoObjects = [];
  const run = () => write(removedPhotos);
  const result = await (scale === undefined
    ? appContext().asyncDb.transaction(run)
    : repos().preferences.writeAtScale(userId, scale, run));
  await deleteStoredPhotoObjects(removedPhotos, userId);
  return result;
}

async function premiumStep(termId: string, message: string, step: () => Promise<unknown>) {
  try {
    await step();
  } catch (error) {
    if (error instanceof ConflictError) throw error;
    logger.error('Failed to write insurance premium expenses', {
      termId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new AppError(message, 500);
  }
}

export async function createTermExpenses(params: TermExpenseParams): Promise<void> {
  const totalCost = effectiveTermCost(params);

  if (totalCost <= 0 || params.vehicleIds.length === 0) return;

  await premiumStep(
    params.termId,
    'The premium expense for this insurance term could not be created, so nothing was saved. ' +
      'Try again.',
    () => createPremiumExpenses(params, totalCost)
  );
  logger.info('Auto-created insurance expenses for term', {
    termId: params.termId,
    vehicleCount: params.vehicleIds.length,
    totalCost,
  });
}

export async function removeTermExpenses(
  termId: string,
  userId: string,
  removedPhotos: PhotoObjects
): Promise<number> {
  const linked = await repos().expenses.findBySource('insurance_term', termId, userId);
  removedPhotos.push(
    ...(await storedPhotoObjects(
      'expense',
      linked.map((expense) => expense.id)
    ))
  );
  return repos().expenses.deleteBySource('insurance_term', termId, userId);
}

export function deleteTermExpenses(termId: string, userId: string): Promise<number> {
  return insuranceWrite(userId, undefined, (removedPhotos) =>
    removeTermExpenses(termId, userId, removedPhotos)
  );
}

function sameTime(a: Date | null | undefined, b: Date | null | undefined): boolean {
  return (a?.getTime() ?? null) === (b?.getTime() ?? null);
}

function termExpenseInputsChanged(previous: TermExpenseParams, next: TermExpenseParams): boolean {
  return (
    previous.totalCost !== next.totalCost ||
    (previous.monthlyCost ?? null) !== (next.monthlyCost ?? null) ||
    !sameTime(previous.startDate, next.startDate) ||
    !sameTime(previous.endDate, next.endDate) ||
    previous.vehicleIds.join(',') !== next.vehicleIds.join(',') ||
    termSplitKey(previous.splitConfig) !== termSplitKey(next.splitConfig)
  );
}

async function termExpensesInSync(params: TermExpenseParams): Promise<boolean> {
  const expectsExpenses = termPremium(params) > 0 && params.vehicleIds.length > 0;
  const linked = await repos().expenses.findBySource(
    'insurance_term',
    params.termId,
    params.userId
  );
  return expectsExpenses === linked.length > 0;
}

export async function updateTermExpenses(
  params: TermExpenseParams,
  previous: TermExpenseParams | undefined,
  removedPhotos: PhotoObjects
): Promise<void> {
  if (
    previous &&
    !termExpenseInputsChanged(previous, params) &&
    (await termExpensesInSync(params))
  ) {
    return;
  }

  const { termId, vehicleIds, userId } = params;
  const totalCost = termPremium(params);
  await premiumStep(
    termId,
    'The premium expense for this insurance term could not be updated, so nothing was saved. ' +
      'Try again.',
    async () => {
      const deleted = await removeTermExpenses(termId, userId, removedPhotos);
      if (totalCost > 0 && vehicleIds.length > 0) await createPremiumExpenses(params, totalCost);
      logger.info('Replaced insurance expenses for term update', { termId, deleted });
    }
  );
}

export const DEV_SOURCE = '37abb8b:backend/src/api/insurance/hooks.ts';
