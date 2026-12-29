import { stringify } from 'csv-stringify/sync';
import type { Context, Next } from 'hono';
import { CONFIG } from '../../config';
import type { Expense } from '../../db/schema';
import { heavyJobLimiter, importPreviewJobLimiter, rateLimiter } from '../../middleware';
import { neutralizeCsvRow } from '../../utils/csv-safety';
import { calendarDayIn } from '../../utils/time-zone';

function exportFuelCells(e: {
  volume: number | null;
  fuelType: string | null;
  chargerType: string | null;
}) {
  return { volume: e.volume ?? '', fuelType: e.fuelType ?? '', chargerType: e.chargerType ?? '' };
}

export const EXPORT_COLUMNS = [
  'date',
  'vehicle',
  'category',
  'amount',
  'currency',
  'mileage',
  'volume',
  'fuelType',
  'chargerType',
  'description',
  'location',
  'tags',
  'missedFillup',
  'createdAt',
  'day',
] as const;

export function expensesCsv(
  rows: readonly Expense[],
  {
    vehicleName,
    currency,
    scale,
    timeZone,
  }: {
    vehicleName: ReadonlyMap<string, string>;
    currency: string;
    scale: number;
    timeZone: string | undefined;
  }
): string {
  // Safe to prefix formula characters only because nothing re-parses this export.
  const records = rows.map((e) =>
    neutralizeCsvRow({
      date: e.date instanceof Date ? e.date.toISOString() : e.date,
      day: calendarDayIn(new Date(e.date), timeZone ?? 'UTC'),
      vehicle: vehicleName.get(e.vehicleId) ?? 'Unknown Vehicle',
      category: e.category,
      amount: e.expenseAmount / scale,
      currency,
      mileage: e.mileage || '',
      ...exportFuelCells(e),
      description: e.description ?? '',
      location: e.location ?? '',
      tags: Array.isArray(e.tags) ? e.tags.join('; ') : '',
      missedFillup: e.missedFillup ? 'true' : 'false',
      createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : (e.createdAt ?? ''),
    })
  );

  const csv = stringify(records, {
    header: true,
    columns: EXPORT_COLUMNS as unknown as string[],
    quoted: true,
    quoted_empty: false,
  });
  return csv;
}

const expenseImportLimiter = rateLimiter({
  ...CONFIG.rateLimit.expenseImport,
  keyGenerator: (c) => `expenseImport:${c.get('user').id}`,
});
const importPreviewLimiter = rateLimiter({
  ...CONFIG.rateLimit.importPreview,
  keyGenerator: (c) => `importPreview:${c.get('user').id}`,
});

export async function importLimits(c: Context, next: Next) {
  const { dryRun } = await c.req.json<{ dryRun?: boolean }>();
  if (dryRun) {
    return importPreviewLimiter(c, async () => {
      const refused = await importPreviewJobLimiter(c, next);
      if (refused) c.res = refused;
    });
  }
  return expenseImportLimiter(c, async () => {
    const refused = await heavyJobLimiter(c, next);
    if (refused) c.res = refused;
  });
}
