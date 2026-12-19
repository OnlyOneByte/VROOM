import { createId } from '@paralleldrive/cuid2';
import { getTableColumns, type SQL, sql } from 'drizzle-orm';
import { insertSelect, rawJsonValue } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { type PhotoRef, reminders, reminderVehicles } from '../../db/schema';
import type { SplitConfig } from '../../db/types';
import { expenseSplitService } from '../expenses/split-service';
import {
  absoluteTotalAfterPrune,
  pruneVehicleFromSplitConfig,
} from '../reminders/split-config-helpers';
import type { HandOverRules } from './hand-over-rules';

export function jsonRows(fields: Record<string, SQL>): SQL {
  const pairs = sql.join(
    Object.entries(fields).map(([key, value]) => sql`${sql.raw(`'${key}'`)}, ${value}`),
    sql`, `
  );
  return ACTIVE_DIALECT === 'pg'
    ? sql`json_agg(json_build_object(${pairs}))`
    : sql`json_group_array(json_object(${pairs}))`;
}

export function parsedRows<T>(value: unknown): T[] {
  return rawJsonValue<T[]>(value) ?? [];
}

const ids = (list: string[]) =>
  sql.join(
    list.map((id) => sql`${id}`),
    sql`, `
  );

function remindersOnCar(car: SQL, from: SQL): SQL {
  return sql`(select rv.reminder_id from reminder_vehicles rv join reminders rr on rr.id = rv.reminder_id where rv.vehicle_id = ${car} and rr.user_id = ${from})`;
}

export function reminderReads(car: SQL, from: SQL) {
  const onCar = remindersOnCar(car, from);
  return {
    reminderRows: sql`(select ${jsonRows({
      id: sql`rm.id`,
      links: sql`(select count(*) from reminder_vehicles l where l.reminder_id = rm.id)`,
      config: sql`rm.expense_split_config`,
      amount: sql`rm.expense_amount`,
    })} from reminders rm where rm.id in ${onCar})`,
    reminderLatest: sql`(select coalesce(max(rm.updated_at), 0) from reminders rm where rm.id in ${onCar})`,
  };
}

interface ReminderRow {
  id: string;
  links: unknown;
  config: unknown;
  amount: unknown;
}

export interface ReminderPlan {
  ids: string[];
  links: number;
  latest: number;
  moved: { id: string; amount: number | null }[];
  pruned: { id: string; config: SplitConfig | null; amount: number | null }[];
  copies: { oldId: string; newId: string; amount: number | null }[];
}

function amountFor(config: SplitConfig | null, amount: number | null, car: string) {
  if (!config || amount === null) return amount;
  const share = expenseSplitService
    .computeAllocations(config, amount)
    .find((a) => a.vehicleId === car);
  return share?.amount ?? amount;
}

export function planReminders(
  rows: unknown,
  latest: unknown,
  car: string,
  mode: 'copy' | 'remove'
): ReminderPlan {
  const plan: ReminderPlan = {
    ids: [],
    links: 0,
    latest: Number(latest ?? 0),
    moved: [],
    pruned: [],
    copies: [],
  };
  for (const row of parsedRows<ReminderRow>(rows)) {
    const config = rawJsonValue<SplitConfig>(row.config);
    const amount = row.amount == null ? null : Number(row.amount);
    const links = Number(row.links);
    plan.ids.push(row.id);
    plan.links += links;
    if (links <= 1) {
      plan.moved.push({ id: row.id, amount: amountFor(config, amount, car) });
      continue;
    }
    const absolute = config ? absoluteTotalAfterPrune(config, car) : null;
    plan.pruned.push({
      id: row.id,
      config: config ? pruneVehicleFromSplitConfig(config, car) : null,
      amount: absolute ?? amount,
    });
    if (mode === 'copy') {
      plan.copies.push({
        oldId: row.id,
        newId: createId(),
        amount: amountFor(config, amount, car),
      });
    }
  }
  return plan;
}

export function sameReminders(p: ReminderPlan, car: string, from: string): SQL {
  const current = remindersOnCar(sql`${car}`, sql`${from}`);
  const unknown = p.ids.length === 0 ? sql`` : sql` and x.reminder_id not in (${ids(p.ids)})`;
  return sql` and not exists (select 1 from reminder_vehicles x join reminders xr on xr.id = x.reminder_id where x.vehicle_id = ${car} and xr.user_id = ${from}${unknown})
    and (select count(*) from reminders c where c.id in ${current}) = ${sql.raw(String(p.ids.length))}
    and (select count(*) from reminder_vehicles y where y.reminder_id in ${current}) = ${sql.raw(String(p.links))}
    and (select coalesce(max(z.updated_at), 0) from reminders z where z.id in ${current}) = ${sql.raw(String(p.latest))}`;
}

interface Parties {
  vehicleId: string;
  from: string;
  to: string;
  now: Date;
}

const amountParam = (amount: number | null) => sql`${sql.param(amount, reminders.expenseAmount)}`;
const configParam = (config: SplitConfig | null) =>
  config === null ? sql`null` : sql`${sql.param(config, reminders.expenseSplitConfig)}`;

export function reminderWrites(p: ReminderPlan, m: Parties, gate: SQL): SQL[] {
  const { vehicleId: car, from, to } = m;
  const now = sql`${sql.param(m.now, reminders.updatedAt)}`;
  const writes: SQL[] = [];
  for (const { id, amount } of p.moved) {
    writes.push(sql`update reminders set user_id = ${to}, created_by = coalesce(created_by, ${from}), client_id = null,
      expense_split_config = null, expense_amount = ${amountParam(amount)}, updated_at = ${now} where id = ${id} and ${gate}`);
  }
  if (p.moved.length > 0) {
    writes.push(
      sql`delete from reminder_notifications where reminder_id in (${ids(p.moved.map((r) => r.id))}) and ${gate}`
    );
  }
  for (const { id, config, amount } of p.pruned) {
    writes.push(
      sql`update reminders set expense_split_config = ${configParam(config)}, expense_amount = ${amountParam(amount)}, updated_at = ${now} where id = ${id} and ${gate}`,
      sql`delete from reminder_vehicles where reminder_id = ${id} and vehicle_id = ${car} and ${gate}`
    );
  }
  const copied = Object.fromEntries(
    Object.entries(getTableColumns(reminders)).map(([key, column]) => [
      key,
      sql.raw(`r."${column.name}"`),
    ])
  );
  for (const { oldId, newId, amount } of p.copies) {
    writes.push(
      insertSelect(
        reminders,
        {
          ...copied,
          id: newId,
          userId: to,
          createdBy: sql`coalesce(r.created_by, ${from})`,
          clientId: null,
          expenseSplitConfig: sql`null`,
          expenseAmount: amount,
          createdAt: m.now,
          updatedAt: m.now,
        },
        sql`from reminders r where r.id = ${oldId} and ${gate}`
      ),
      insertSelect(reminderVehicles, { reminderId: newId, vehicleId: car }, sql`where ${gate}`)
    );
  }
  return writes;
}

const sourceIs = (type: string) => sql`coalesce(source_type, '') = ${sql.raw(`'${type}'`)}`;

export function expenseSources(p: ReminderPlan, copyCosts: boolean) {
  const kept = [...p.moved.map((r) => r.id), ...p.copies.map((r) => r.oldId)];
  const lostReminder =
    kept.length === 0
      ? sourceIs('reminder')
      : sql`(${sourceIs('reminder')} and coalesce(source_id, '') not in (${ids(kept)}))`;
  const premium = copyCosts ? sourceIs('insurance_term') : sql`1 = 0`;
  const detached = sql`(${lostReminder} or ${premium})`;
  const repointed = p.copies.map(
    ({ oldId, newId }) => sql` when ${sourceIs('reminder')} and source_id = ${oldId} then ${newId}`
  );
  return {
    premium,
    kept: copyCosts ? sql`` : sql` and not ${sourceIs('insurance_term')}`,
    sourceId: sql`case when ${detached} then null${sql.join(repointed, sql``)} else source_id end`,
    sourceType: sql`case when ${detached} then null else source_type end`,
  };
}

export function insuranceWrites(car: string, copyCosts: boolean, gate: SQL): SQL[] {
  return [
    sql`delete from insurance_term_vehicles where vehicle_id = ${car} and ${gate}`,
    sql`delete from insurance_coverages where vehicle_id = ${car} and ${gate}`,
    sql`update insurance_claims set vehicle_id = null where vehicle_id = ${car} and ${gate}`,
    ...(copyCosts
      ? []
      : [
          sql`delete from expenses where vehicle_id = ${car} and source_type = 'insurance_term' and ${gate}`,
        ]),
  ];
}

export function photosOnCar(car: SQL | string, onlyPremium = false): SQL {
  const premium = onlyPremium ? sql` and pe.source_type = 'insurance_term'` : sql``;
  const expensePhotos = sql`select p.id from photos p where p.entity_type = 'expense' and p.entity_id in (select pe.id from expenses pe where pe.vehicle_id = ${car}${premium})`;
  if (onlyPremium) return expensePhotos;
  return sql`select p.id from photos p where p.entity_type = 'vehicle' and p.entity_id = ${car}
    union all ${expensePhotos}
    union all select p.id from photos p where p.entity_type = 'odometer_entry' and p.entity_id in (select po.id from odometer_entries po where po.vehicle_id = ${car})`;
}

export function photosLeaving(
  car: string,
  offer: { copyPhotos: boolean; copyInsuranceCosts: boolean },
  rules: HandOverRules
): SQL | null {
  const copyCosts = offer.copyInsuranceCosts;
  if (!offer.copyPhotos && rules.photosNotCopied === 'delete') return photosOnCar(car);
  return copyCosts ? null : photosOnCar(car, true);
}

export function leavingRefs(doomed: SQL): SQL {
  return sql`(select ${jsonRows({
    providerId: sql`pr.provider_id`,
    storageRef: sql`pr.storage_ref`,
    status: sql`pr.status`,
  })} from photo_refs pr where pr.photo_id in (${doomed}))`;
}

export function refsOf(value: unknown): PhotoRef[] {
  return parsedRows<PhotoRef>(value);
}
