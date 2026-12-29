import { eq, type SQL, sql } from 'drizzle-orm';
import {
  expenses,
  insuranceClaims,
  insurancePolicies,
  odometerEntries,
  photoRefs,
  photos,
  userProviders,
  vehicles,
} from '../../db/schema';

const ownerOfCar = (car: SQL) =>
  sql`(select ${vehicles.userId} from ${vehicles} where ${vehicles.id} = ${car})`;

const carOf = (table: typeof expenses | typeof odometerEntries, entityId: SQL) =>
  sql`(select ${table.vehicleId} from ${table} where ${table.id} = ${entityId})`;

export function photoEntityOwner(): SQL {
  const entityId = sql`${photos.entityId}`;
  const policyOwner = sql`(select ${insurancePolicies.userId} from ${insurancePolicies} where ${insurancePolicies.id} = ${photos.entityId})`;
  const claimOwner = sql`(select ${insurancePolicies.userId} from ${insuranceClaims} inner join ${insurancePolicies} on ${eq(insurancePolicies.id, insuranceClaims.policyId)} where ${insuranceClaims.id} = ${photos.entityId})`;
  const byEntity = sql`case ${photos.entityType}
    when 'vehicle' then ${ownerOfCar(entityId)}
    when 'expense' then ${ownerOfCar(carOf(expenses, entityId))}
    when 'odometer_entry' then ${ownerOfCar(carOf(odometerEntries, entityId))}
    when 'insurance_policy' then ${policyOwner}
    when 'insurance_claim' then ${claimOwner}
  end`;
  return sql`coalesce(${byEntity}, ${photos.userId})`;
}

const recipientHoldsReadableCopy = () =>
  sql`exists (select 1 from photo_refs o join user_providers ou on ou.id = o.provider_id
    where o.photo_id = ${photoRefs.photoId} and ou.user_id = ${photoEntityOwner()} and o.status = 'active' and o.storage_ref <> ''
      and ou.status not in ('needs_reauth', 'error'))`;

const photoRowNamesAnotherAccount = () => sql`${photos.userId} <> ${photoEntityOwner()}`;

const recipientHasStorage = () =>
  sql`exists (select 1 from user_providers s
    where s.user_id = ${photoEntityOwner()} and s.domain = 'storage' and s.status <> 'disabled')`;

export const onOthersRecordAtItsStorage = (leaverId: string): SQL =>
  sql`${userProviders.userId} = ${leaverId} and ${photoEntityOwner()} <> ${leaverId}`;

export const waitsOnACopy = (): SQL =>
  sql`not ${recipientHoldsReadableCopy()} and (${photoRowNamesAnotherAccount()} or ${recipientHasStorage()})`;

export const namesAStoredObject = (): SQL =>
  sql`${photoRefs.status} = 'active' and ${photoRefs.storageRef} <> ''`;

export const copyable = (): SQL =>
  sql`${namesAStoredObject()} and not ${recipientHoldsReadableCopy()} and not ${photoRowNamesAnotherAccount()} and ${recipientHasStorage()}`;

export const droppable = (): SQL =>
  sql`not ${recipientHoldsReadableCopy()} and not ${photoRowNamesAnotherAccount()} and not ${recipientHasStorage()}`;

export const asFlag = (condition: SQL) => sql<number>`case when ${condition} then 1 else 0 end`;

export function recipientsAtItsStorage(leaverId: string): SQL {
  return sql`select ${photoEntityOwner()} from ${photoRefs}
    inner join ${userProviders} on ${eq(userProviders.id, photoRefs.providerId)}
    inner join ${photos} on ${eq(photos.id, photoRefs.photoId)}
    where ${onOthersRecordAtItsStorage(leaverId)}`;
}

export function carOfEntity(entityType: string, entityId: string): SQL | null {
  if (entityType === 'vehicle') return sql`${entityId}`;
  if (entityType === 'expense') return carOf(expenses, sql`${entityId}`);
  if (entityType === 'odometer_entry') return carOf(odometerEntries, sql`${entityId}`);
  return null;
}
