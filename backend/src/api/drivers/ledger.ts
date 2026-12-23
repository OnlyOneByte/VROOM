import { z } from 'zod';
import { CONFIG } from '../../config';
import { boundedDollarsToCents } from '../../utils/money';
import type { DriverView } from './repository';

const driverId = z.string().min(1).max(64);

export const settlementSchema = z
  .strictObject({
    fromDriverId: driverId,
    toDriverId: driverId,
    amount: boundedDollarsToCents('Amount', CONFIG.validation.expense.maxAmount, (n) =>
      n.gt(0, 'Amount must be greater than 0')
    ),
    date: z.iso.datetime({ offset: true }),
    note: z.string().trim().max(200).optional(),
  })
  .refine((s) => s.fromDriverId !== s.toDriverId, {
    message: "A driver can't pay themselves",
    path: ['toDriverId'],
  });

export interface SettlementEntry {
  id: string;
  fromDriverId: string;
  toDriverId: string;
  amount: number;
  date: Date;
  note: string | null;
  createdAt: Date;
}

export function settledBy(entries: readonly SettlementEntry[] = []): Map<string, number> {
  const settled = new Map<string, number>();
  for (const e of entries) {
    settled.set(e.fromDriverId, (settled.get(e.fromDriverId) ?? 0) + e.amount);
    settled.set(e.toDriverId, (settled.get(e.toDriverId) ?? 0) - e.amount);
  }
  return settled;
}

function newestFirst(a: SettlementEntry, b: SettlementEntry): number {
  return (
    b.date.getTime() - a.date.getTime() ||
    b.createdAt.getTime() - a.createdAt.getTime() ||
    b.id.localeCompare(a.id)
  );
}

export function ledgerView(
  entries: readonly SettlementEntry[],
  options: {
    everyone: boolean;
    ownDriver: string | null;
    scale: number;
    drivers: readonly DriverView[];
  }
) {
  const names = new Map(options.drivers.map((d) => [d.id, d.name]));
  const nameOf = (id: string) => names.get(id) ?? 'Driver';
  const sees = (e: SettlementEntry) =>
    options.everyone || e.fromDriverId === options.ownDriver || e.toDriverId === options.ownDriver;
  return entries
    .filter(sees)
    .sort(newestFirst)
    .map((e) => ({
      id: e.id,
      fromDriverId: e.fromDriverId,
      fromName: nameOf(e.fromDriverId),
      toDriverId: e.toDriverId,
      toName: nameOf(e.toDriverId),
      amount: e.amount / options.scale,
      date: e.date.toISOString(),
      note: e.note,
    }));
}
