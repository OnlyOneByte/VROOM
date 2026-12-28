import { expect, spyOn } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import {
  expenses,
  userPreferences,
  userProviders,
  vehicleFinancing,
  vehicles,
} from '../../../db/schema';
import { ConflictError } from '../../../errors';
import { PHOTO_CATEGORIES, type PhotoCategory, type StorageConfig } from '../../../types';
import { backupService } from '../backup';

export const CURRENCY_CHANGED =
  'The currency changed while this backup was being read. Reload and try again.';
export const RECORDS_CONFLICT =
  'This backup contains records that conflict with existing data, so nothing was restored.';
const GATE_LIMIT_MS = 5_000;

export const BACKUP_CAR = 'money-lock-backup-car';
export const BACKUP_EXPENSE = 'money-lock-backup-expense';
export const SEED_CAR = 'money-lock-seed-car';
export const SEED_EXPENSE = 'money-lock-seed-expense';
const SEED_LOAN = 'money-lock-seed-loan';

function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

export async function reachedWithin(
  reached: Promise<unknown>,
  ms = GATE_LIMIT_MS
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([reached.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

type AsyncMethod = (...args: unknown[]) => Promise<unknown>;

function pausing(target: object, method: string, after: boolean, nth = 1) {
  const reached = gate();
  const resume = gate();
  const host = target as Record<string, AsyncMethod>;
  const original = (host[method] as AsyncMethod).bind(target);
  let calls = 0;
  const hold = async () => {
    calls += 1;
    if (calls !== nth) return;
    reached.open();
    await resume.opened;
  };
  const spy = spyOn(host, method).mockImplementation(async (...args: unknown[]) => {
    if (!after) {
      await hold();
      return original(...args);
    }
    const result = await original(...args);
    await hold();
    return result;
  });
  return {
    reached: reached.opened,
    resume: resume.open,
    restore: () => {
      resume.open();
      spy.mockRestore();
    },
  };
}

export const pauseFirstCallBefore = (target: object, method: string) =>
  pausing(target, method, false);
export const pauseFirstCallAfter = (target: object, method: string) =>
  pausing(target, method, true);
export const pauseCallAfter = (target: object, method: string, nth: number) =>
  pausing(target, method, true, nth);

export function gateNextTransaction() {
  const db = appContext().asyncDb as unknown as Record<string, AsyncMethod>;
  const called = gate();
  const original = (db.transaction as AsyncMethod).bind(db);
  const spy = spyOn(db, 'transaction').mockImplementation((...args: unknown[]) => {
    called.open();
    return original(...args);
  });
  return { called: called.opened, restore: () => spy.mockRestore() };
}

export async function settledTurns(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn++) await new Promise((resolve) => setImmediate(resolve));
}

export function tracked<T>(promise: Promise<T>) {
  const state = { settled: false };
  const done = promise.finally(() => {
    state.settled = true;
  });
  done.catch(() => undefined);
  return { done, isSettled: () => state.settled };
}

export async function setCurrency(userId: string, currencyUnit: string): Promise<void> {
  await repos().preferences.getOrCreate(userId);
  await appContext()
    .asyncDb.update(userPreferences)
    .set({ currencyUnit })
    .where(eq(userPreferences.userId, userId));
}

export async function backupOf(
  userId: string,
  currencyUnit: string | null,
  expenseAmount: number
): Promise<Buffer> {
  const db = appContext().asyncDb;
  const previous = (await repos().preferences.getByUserId(userId))?.currencyUnit;
  if (currencyUnit) await setCurrency(userId, currencyUnit);
  else await db.delete(userPreferences).where(eq(userPreferences.userId, userId));
  await db
    .insert(vehicles)
    .values({ id: BACKUP_CAR, userId, make: 'Backup', model: 'Car', year: 2021 });
  await db.insert(expenses).values({
    id: BACKUP_EXPENSE,
    vehicleId: BACKUP_CAR,
    userId,
    category: 'fuel',
    date: new Date(Date.UTC(2024, 0, 15)),
    expenseAmount,
  });
  const zip = await backupService.exportAsZip(userId);
  await db.delete(expenses).where(eq(expenses.id, BACKUP_EXPENSE));
  await db.delete(vehicles).where(eq(vehicles.id, BACKUP_CAR));
  if (previous === undefined) {
    await db.delete(userPreferences).where(eq(userPreferences.userId, userId));
  } else {
    await setCurrency(userId, previous);
  }
  return zip;
}

export async function seedMoney(userId: string): Promise<void> {
  const db = appContext().asyncDb;
  await db.insert(vehicles).values({
    id: SEED_CAR,
    userId,
    make: 'Seed',
    model: 'Car',
    year: 2020,
    purchasePrice: 5000,
  });
  await db.insert(vehicleFinancing).values({
    id: SEED_LOAN,
    vehicleId: SEED_CAR,
    provider: 'Seed Bank',
    originalAmount: 400000,
    termMonths: 12,
    startDate: new Date(Date.UTC(2024, 0, 1)),
    paymentAmount: 2000,
  });
  await db.insert(expenses).values({
    id: SEED_EXPENSE,
    vehicleId: SEED_CAR,
    userId,
    category: 'maintenance',
    date: new Date(Date.UTC(2024, 1, 1)),
    expenseAmount: 3000,
  });
}

export interface MoneyState {
  currency: string[];
  carPrice: Record<string, number | null>;
  expenses: Record<string, number>;
  loan: { originalAmount: number; paymentAmount: number } | null;
}

export async function moneyState(userId: string): Promise<MoneyState> {
  const db = appContext().asyncDb;
  const prefs = await db
    .select({ currency: userPreferences.currencyUnit })
    .from(userPreferences)
    .where(eq(userPreferences.userId, userId));
  const cars = await db
    .select({ id: vehicles.id, price: vehicles.purchasePrice })
    .from(vehicles)
    .where(eq(vehicles.userId, userId));
  const spent = await db
    .select({ id: expenses.id, amount: expenses.expenseAmount })
    .from(expenses)
    .where(eq(expenses.userId, userId));
  const [loan] = await db
    .select({
      originalAmount: vehicleFinancing.originalAmount,
      paymentAmount: vehicleFinancing.paymentAmount,
    })
    .from(vehicleFinancing)
    .where(eq(vehicleFinancing.id, SEED_LOAN));
  return {
    currency: prefs.map((row) => row.currency),
    carPrice: Object.fromEntries(cars.map((car) => [car.id, car.price])),
    expenses: Object.fromEntries(spent.map((row) => [row.id, Number(row.amount)])),
    loan: loan
      ? { originalAmount: Number(loan.originalAmount), paymentAmount: Number(loan.paymentAmount) }
      : null,
  };
}

export function expectConflict(error: unknown, message: string): void {
  expect(error).toBeInstanceOf(ConflictError);
  const { code, statusCode } = error as ConflictError;
  expect({ code, statusCode, message: (error as Error).message }).toEqual({
    code: 'ConflictError',
    statusCode: 409,
    message,
  });
}

export function rejectionOf(outcome: PromiseSettledResult<unknown>): unknown {
  expect(outcome.status, 'the restore was refused').toBe('rejected');
  return (outcome as PromiseRejectedResult).reason;
}

export function fulfilledValue<T>(outcome: PromiseSettledResult<T>): T {
  if (outcome.status === 'rejected') throw outcome.reason;
  return outcome.value;
}

export const PHOTO_PROVIDER = 'money-lock-photo-provider';
const RECEIPT_PROVIDER = 'money-lock-receipt-provider';

function categoriesEnabled(enabled: readonly PhotoCategory[]) {
  return Object.fromEntries(
    PHOTO_CATEGORIES.map((category) => [
      category,
      { enabled: enabled.includes(category), folderPath: '/vroom' },
    ])
  ) as StorageConfig['providerCategories'][string];
}

export function storageWithReceipts(receipts: boolean): StorageConfig {
  return {
    defaults: {
      vehicle_photos: PHOTO_PROVIDER,
      expense_receipts: receipts ? RECEIPT_PROVIDER : null,
      insurance_docs: null,
      odometer_readings: null,
    },
    providerCategories: {
      [PHOTO_PROVIDER]: categoriesEnabled(['vehicle_photos']),
      [RECEIPT_PROVIDER]: categoriesEnabled(receipts ? ['expense_receipts'] : []),
    },
  };
}

const CURRENCY_AND_PHOTOS_OFF = {
  currencyUnit: 'JPY',
  storageConfig: { defaults: { vehicle_photos: null }, providerCategories: {} },
};

export function photosOffReceiptsOff(): StorageConfig {
  const receiptsOff = storageWithReceipts(false);
  return { ...receiptsOff, defaults: { ...receiptsOff.defaults, vehicle_photos: null } };
}

const setStorage = (userId: string, storageConfig: StorageConfig) =>
  appContext()
    .asyncDb.update(userPreferences)
    .set({ storageConfig })
    .where(eq(userPreferences.userId, userId));

export async function seedStorageDestinations(userId: string): Promise<void> {
  await repos().preferences.getOrCreate(userId);
  await appContext()
    .asyncDb.insert(userProviders)
    .values(
      [PHOTO_PROVIDER, RECEIPT_PROVIDER].map((id) => ({
        id,
        userId,
        domain: 'storage',
        providerType: 'google-drive',
        displayName: id,
        credentials: 'not-a-credential',
      }))
    );
  await setStorage(userId, storageWithReceipts(true));
}

export const disableReceiptDestination = (userId: string) =>
  setStorage(userId, storageWithReceipts(false));

export async function savedSettings(
  userId: string
): Promise<{ currencyUnit: string; storageConfig: unknown }> {
  const [row] = await appContext()
    .asyncDb.select({
      currencyUnit: userPreferences.currencyUnit,
      storageConfig: userPreferences.storageConfig,
    })
    .from(userPreferences)
    .where(eq(userPreferences.userId, userId));
  return row ?? { currencyUnit: '', storageConfig: null };
}

const GEO_PROVIDER = 'money-lock-geo-provider';
const LLM_PROVIDER = 'money-lock-llm-provider';

export const PHOTO_BACKUP = {
  providers: {
    [PHOTO_PROVIDER]: { enabled: true, folderPath: '/vroom-backups', retentionCount: 3 },
  },
};
export const GEO_AND_LLM_DEFAULTS = { geo: GEO_PROVIDER, 'ai.llm': LLM_PROVIDER };

export const MIXED_CURRENCY_PUT = {
  ...CURRENCY_AND_PHOTOS_OFF,
  providerDefaults: { geo: GEO_PROVIDER },
  backupConfig: PHOTO_BACKUP,
};

export const CURRENCY_AND_BACKUP_PUT = { currencyUnit: 'JPY', backupConfig: PHOTO_BACKUP };

export const deletePhotoProvider = () =>
  appContext().asyncDb.delete(userProviders).where(eq(userProviders.id, PHOTO_PROVIDER));

export async function seedDefaultProviders(userId: string): Promise<void> {
  await appContext()
    .asyncDb.insert(userProviders)
    .values(
      [
        { id: GEO_PROVIDER, domain: 'geo' },
        { id: LLM_PROVIDER, domain: 'llm' },
      ].map(({ id, domain }) => ({
        id,
        userId,
        domain,
        providerType: 'custom',
        displayName: id,
        credentials: 'not-a-credential',
      }))
    );
}

export const changeLlmDefault = (userId: string) =>
  repos().preferences.mergeJsonField(userId, 'providerDefaults', { 'ai.llm': LLM_PROVIDER });

export async function savedProviderSettings(
  userId: string
): Promise<{ providerDefaults: unknown; backupConfig: unknown }> {
  const [row] = await appContext()
    .asyncDb.select({
      providerDefaults: userPreferences.providerDefaults,
      backupConfig: userPreferences.backupConfig,
    })
    .from(userPreferences)
    .where(eq(userPreferences.userId, userId));
  return row ?? { providerDefaults: null, backupConfig: null };
}
