import { createId } from '@paralleldrive/cuid2';
import { getTableColumns, type SQL, sql } from 'drizzle-orm';
import { insertSelect, rawJsonValue } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { type PhotoRef, photoHandOvers, reminders, reminderVehicles } from '../../db/schema';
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
      config: sql`cast(rm.expense_split_config as text)`,
      amount: sql`rm.expense_amount`,
    })} from reminders rm where rm.id in ${onCar})`,
  };
}

interface ReminderRow {
  id: string;
  links: unknown;
  config: unknown;
  amount: unknown;
}

interface SeenReminder {
  id: string;
  links: number;
  config: string | null;
  amount: number | null;
}

export interface ReminderPlan {
  seen: SeenReminder[];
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

function seenReminder(row: ReminderRow): SeenReminder {
  return {
    id: row.id,
    links: Number(row.links),
    config: row.config == null ? null : String(row.config),
    amount: row.amount == null ? null : Number(row.amount),
  };
}

export function planReminders(rows: unknown, car: string, mode: 'copy' | 'remove'): ReminderPlan {
  const plan: ReminderPlan = { seen: [], moved: [], pruned: [], copies: [] };
  for (const row of parsedRows<ReminderRow>(rows)) {
    const seen = seenReminder(row);
    const { amount, links } = seen;
    const config = seen.config === null ? null : rawJsonValue<SplitConfig>(seen.config);
    plan.seen.push(seen);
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
  const known = p.seen.map((r) => r.id);
  const unknown = known.length === 0 ? sql`` : sql` and x.reminder_id not in (${ids(known)})`;
  const unchanged = p.seen.map(
    (r) => sql` and exists (select 1 from reminders q where q.id = ${r.id} and q.user_id = ${from}
      and coalesce(cast(q.expense_split_config as text), '') = ${r.config ?? ''}
      and coalesce(q.expense_amount, -1) = ${intParam(r.amount ?? -1)}
      and (select count(*) from reminder_vehicles y where y.reminder_id = q.id) = ${intParam(r.links)})`
  );
  return sql` and not exists (select 1 from reminder_vehicles x join reminders xr on xr.id = x.reminder_id where x.vehicle_id = ${car} and xr.user_id = ${from}${unknown})
    and (select count(*) from reminders c where c.id in ${current}) = ${intParam(known.length)}${sql.join(unchanged, sql``)}`;
}

const pick = <T>(rows: T[], key: (row: T) => string, value: (row: T) => SQL) =>
  sql`case id ${sql.join(
    rows.map((row) => sql`when ${key(row)} then ${value(row)}`),
    sql` `
  )} end`;

interface Parties {
  vehicleId: string;
  from: string;
  to: string;
  now: Date;
}

const intParam = (amount: number | null) =>
  sql`cast(${sql.param(amount, reminders.expenseAmount)} as integer)`;
const configParam = (config: SplitConfig | null) =>
  config === null ? sql`null` : sql`${sql.param(config, reminders.expenseSplitConfig)}`;

export function reminderWrites(p: ReminderPlan, m: Parties, gate: SQL): SQL[] {
  const { vehicleId: car, from, to } = m;
  const now = sql`${sql.param(m.now, reminders.updatedAt)}`;
  const writes: SQL[] = [];
  if (p.moved.length > 0) {
    const moved = ids(p.moved.map((r) => r.id));
    const amount = pick(
      p.moved,
      (r) => r.id,
      (r) => intParam(r.amount)
    );
    writes.push(
      sql`update reminders set user_id = ${to}, created_by = coalesce(created_by, ${from}), client_id = null,
      expense_split_config = null, expense_amount = ${amount}, updated_at = ${now} where id in (${moved}) and ${gate}`,
      sql`delete from reminder_notifications where reminder_id in (${moved}) and ${gate}`
    );
  }
  if (p.pruned.length > 0) {
    const pruned = ids(p.pruned.map((r) => r.id));
    const chosen = pick(
      p.pruned,
      (r) => r.id,
      (r) => configParam(r.config)
    );
    const config = ACTIVE_DIALECT === 'pg' ? sql`cast(${chosen} as jsonb)` : chosen;
    const amount = pick(
      p.pruned,
      (r) => r.id,
      (r) => intParam(r.amount)
    );
    writes.push(
      sql`update reminders set expense_split_config = ${config}, expense_amount = ${amount}, updated_at = ${now} where id in (${pruned}) and ${gate}`,
      sql`delete from reminder_vehicles where reminder_id in (${pruned}) and vehicle_id = ${car} and ${gate}`
    );
  }
  const copied = Object.fromEntries(
    Object.entries(getTableColumns(reminders)).map(([key, column]) => [
      key,
      sql.raw(`r."${column.name}"`),
    ])
  );
  if (p.copies.length === 0) return writes;
  const copies = sql`(values ${sql.join(
    p.copies.map(
      (c) => sql`(cast(${c.oldId} as text), cast(${c.newId} as text), ${intParam(c.amount)})`
    ),
    sql`, `
  )}) c`;
  writes.push(
    insertSelect(
      reminders,
      {
        ...copied,
        id: sql`c.column2`,
        userId: to,
        createdBy: sql`coalesce(r.created_by, ${from})`,
        clientId: null,
        expenseSplitConfig: sql`null`,
        expenseAmount: sql`c.column3`,
        createdAt: m.now,
        updatedAt: m.now,
      },
      sql`from reminders r join ${copies} on c.column1 = r.id where ${gate}`
    ),
    insertSelect(
      reminderVehicles,
      { reminderId: sql`c.column2`, vehicleId: car },
      sql`from ${copies} where ${gate}`
    )
  );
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
  const strayed =
    p.moved.length === 0
      ? sql`1 = 0`
      : sql`(${sourceIs('reminder')} and source_id in (${ids(p.moved.map((r) => r.id))}))`;
  return {
    premium,
    strayed,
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

export function storesPhotos(user: SQL): SQL {
  return sql`exists (select 1 from user_providers sp where sp.user_id = ${user} and sp.domain = 'storage' and sp.status <> 'disabled')`;
}

export function stillHandingOver(car: SQL | string, to: SQL): SQL {
  return sql`exists (select 1 from photo_hand_overs ho join photo_refs ht on ht.id = ho.ref_id
    join user_providers hs on hs.id = ht.provider_id
    where ht.photo_id in (${photosOnCar(car)}) and hs.user_id <> ${to})`;
}

interface PhotoMove {
  vehicleId: string;
  from: string;
  to: string;
  transferId: string;
  now: Date;
}

export function photoWrites(m: PhotoMove, doomed: SQL | null, gate: SQL): SQL[] {
  const kept = doomed ? sql` where mp.id not in (${doomed})` : sql``;
  const moving = sql`select mp.id from (${photosOnCar(m.vehicleId)}) mp${kept}`;
  return [
    sql`update photos set user_id = ${m.to}, created_by = coalesce(created_by, ${m.from}) where id in (${moving}) and ${gate}`,
    insertSelect(
      photoHandOvers,
      { refId: sql`hr.id`, transferId: m.transferId, createdAt: m.now },
      sql`from photo_refs hr join user_providers hp on hp.id = hr.provider_id
        where hr.photo_id in (${moving}) and hr.status = 'active' and hp.user_id = ${m.from}
          and not exists (select 1 from photo_hand_overs hx where hx.ref_id = hr.id) and ${gate}`
    ),
    sql`delete from photo_refs where photo_id in (${moving}) and status <> 'active' and ${gate}`,
  ];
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
