import type { Column, SQL, SQLWrapper, Table } from 'drizzle-orm';
import { and, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { CONFIG } from '../../config';
import { rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppHandle } from '../../db/handle';
import type { UserProvider } from '../../db/schema';
import {
  expenses,
  insuranceClaims,
  insuranceCoverages,
  insurancePolicies,
  insurancePolicyDrivers,
  insuranceTermDiscounts,
  insuranceTerms,
  insuranceTermVehicleSelectionOrder,
  insuranceTermVehicles,
  odometerEntries,
  photoRefs,
  photos,
  reminderNotifications,
  reminders,
  reminderVehicles,
  syncState,
  tripCheckins,
  trips,
  userPreferences,
  userProviders,
  users,
  vehicleDrivers,
  vehicleFinancing,
  vehicleShares,
  vehicles,
} from '../../db/schema';
import type { BackupData } from '../../types';
import { chunk } from '../../utils/chunk';
import { ownedVehiclesScope } from '../../utils/vehicle-access';
import { storageProviderDescriptor } from '../providers/domains/storage/registry';
import { BackupFormatChecks } from './backup-format';

function normalizeEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  try {
    const url = new URL(trimmed);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    const [host = '', ...path] = trimmed.split('/');
    return [host.toLowerCase(), ...path].join('/').replace(/\/+$/, '');
  }
}

export function normalizeStorageIdentity(identity: string): string {
  if (!identity.startsWith('s3:')) return identity;
  const endpointAndBucket = identity.slice('s3:'.length);
  const slash = endpointAndBucket.lastIndexOf('/');
  if (slash === -1) return identity;
  return `s3:${normalizeEndpoint(endpointAndBucket.slice(0, slash))}/${endpointAndBucket.slice(slash + 1)}`;
}

export function storageProviderIdentity(
  provider: Pick<UserProvider, 'providerType' | 'config'>
): string | null {
  const config = (provider.config ?? {}) as Record<string, unknown>;
  const identity = storageProviderDescriptor(provider.providerType)?.identity;
  if (identity) {
    const raw = identity(config);
    return raw ? normalizeStorageIdentity(raw) : null;
  }
  return config.accountEmail ? `${provider.providerType}:${String(config.accountEmail)}` : null;
}

function savedTripCheckins(userId: string): SQL {
  return and(
    eq(tripCheckins.userId, userId),
    sql`exists (select 1 from ${trips} where ${trips.id} = ${tripCheckins.tripId} and ${trips.vehicleId} = ${tripCheckins.vehicleId} and ${eq(trips.userId, userId)})`
  ) as SQL;
}

function jsonRows(value: unknown): Record<string, unknown>[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
}

function decodeJsonRows<T>(table: Table, value: unknown): T[] {
  const columns = Object.entries(getTableColumns(table));
  return jsonRows(value).map((raw) => {
    const row: Record<string, unknown> = {};
    for (const [key, column] of columns) {
      const cell = raw[column.name];
      row[key] = cell === null || cell === undefined ? null : column.mapFromDriverValue(cell);
    }
    return row as T;
  });
}

export class BackupSnapshotReader extends BackupFormatChecks {
  createBackup(userId: string): Promise<BackupData> {
    const db = appContext().asyncDb;
    if (dbCapabilities().oneStatement) return this.readBackupInOneStatement(db, userId);
    return db.transaction((tx) => this.readBackup(tx, userId), { mode: 'read' });
  }

  private async readBackupInOneStatement(db: AppHandle, userId: string): Promise<BackupData> {
    const owned = (_table: Table, query: SQLWrapper, order?: SQL) =>
      sql`(select coalesce(json_agg(t${order ? sql` order by ${order}` : sql``}), '[]') from (${query}) t)`;
    const ownedCar = (column: Column) =>
      sql`${column} in (select ${vehicles.id} from ${vehicles} where ${ownedVehiclesScope(userId)})`;
    const policyIds = sql`select ${insurancePolicies.id} from ${insurancePolicies} where ${eq(insurancePolicies.userId, userId)}`;
    const termIds = sql`select ${insuranceTerms.id} from ${insuranceTerms} where ${insuranceTerms.policyId} in (${policyIds})`;
    const photoIds = sql`select ${photos.id} from ${photos} where ${eq(photos.userId, userId)}`;
    const reminderIds = sql`select ${reminders.id} from ${reminders} where ${eq(reminders.userId, userId)}`;
    const providerIds = sql`select ${photoRefs.providerId} from ${photoRefs} where ${photoRefs.photoId} in (${photoIds})`;
    const parts: Record<string, SQL> = {
      vehicles: owned(vehicles, db.select().from(vehicles).where(ownedVehiclesScope(userId))),
      expenses: owned(expenses, db.select().from(expenses).where(eq(expenses.userId, userId))),
      financing: owned(
        vehicleFinancing,
        db.select().from(vehicleFinancing).where(ownedCar(vehicleFinancing.vehicleId))
      ),
      insurance: owned(
        insurancePolicies,
        db.select().from(insurancePolicies).where(eq(insurancePolicies.userId, userId))
      ),
      odometer: owned(
        odometerEntries,
        db.select().from(odometerEntries).where(ownedCar(odometerEntries.vehicleId))
      ),
      trips: owned(trips, db.select().from(trips).where(eq(trips.userId, userId))),
      tripCheckins: owned(
        tripCheckins,
        db.select().from(tripCheckins).where(savedTripCheckins(userId))
      ),
      vehicleDrivers: owned(
        vehicleDrivers,
        db.select().from(vehicleDrivers).where(ownedCar(vehicleDrivers.vehicleId))
      ),
      insuranceTerms: owned(
        insuranceTerms,
        db.select().from(insuranceTerms).where(sql`${insuranceTerms.policyId} in (${policyIds})`)
      ),
      insuranceTermVehicles: owned(
        insuranceTermVehicles,
        db
          .select()
          .from(insuranceTermVehicles)
          .where(sql`${insuranceTermVehicles.termId} in (${termIds})`),
        sql`t.position`
      ),
      insuranceClaims: owned(
        insuranceClaims,
        db.select().from(insuranceClaims).where(sql`${insuranceClaims.policyId} in (${policyIds})`)
      ),
      insuranceCoverages: owned(
        insuranceCoverages,
        db
          .select()
          .from(insuranceCoverages)
          .where(sql`${insuranceCoverages.termId} in (${termIds})`)
      ),
      insurancePolicyDrivers: owned(
        insurancePolicyDrivers,
        db
          .select()
          .from(insurancePolicyDrivers)
          .where(sql`${insurancePolicyDrivers.policyId} in (${policyIds})`),
        sql`t.position`
      ),
      insuranceTermDiscounts: owned(
        insuranceTermDiscounts,
        db
          .select()
          .from(insuranceTermDiscounts)
          .where(sql`${insuranceTermDiscounts.termId} in (${termIds})`)
      ),
      photos: owned(photos, db.select().from(photos).where(eq(photos.userId, userId))),
      photoRefs: owned(
        photoRefs,
        db.select().from(photoRefs).where(sql`${photoRefs.photoId} in (${photoIds})`)
      ),
      providers: owned(
        userProviders,
        db
          .select()
          .from(userProviders)
          .where(
            and(eq(userProviders.userId, userId), sql`${userProviders.id} in (${providerIds})`)
          )
      ),
      userPreferences: owned(
        userPreferences,
        db.select().from(userPreferences).where(eq(userPreferences.userId, userId))
      ),
      syncState: owned(syncState, db.select().from(syncState).where(eq(syncState.userId, userId))),
      reminders: owned(reminders, db.select().from(reminders).where(eq(reminders.userId, userId))),
      reminderVehicles: owned(
        reminderVehicles,
        db
          .select()
          .from(reminderVehicles)
          .where(sql`${reminderVehicles.reminderId} in (${reminderIds})`)
      ),
      reminderNotifications: owned(
        reminderNotifications,
        db
          .select()
          .from(reminderNotifications)
          .where(
            and(
              eq(reminderNotifications.userId, userId),
              sql`${reminderNotifications.reminderId} in (${reminderIds})`
            )
          )
      ),
      vehicleShares: owned(
        vehicleShares,
        db
          .select({
            ...getTableColumns(vehicleShares),
            inviteeEmail:
              sql`(select ${users.email} from ${users} where ${users.id} = ${vehicleShares.sharedWithId})`.as(
                'invitee_email'
              ),
          })
          .from(vehicleShares)
          .where(and(ownedCar(vehicleShares.vehicleId), eq(vehicleShares.status, 'accepted')))
      ),
    };
    const columns = Object.entries(parts).map(
      ([name, part]) => sql`${part} as ${sql.identifier(name)}`
    );
    const [row] = await rawAll<Record<string, unknown>>(
      db,
      sql`select ${sql.join(columns, sql`, `)}`
    );
    const take = <T>(table: Table, name: string) => decodeJsonRows<T>(table, row?.[name]);
    const shares = take<typeof vehicleShares.$inferSelect>(vehicleShares, 'vehicleShares');
    const inviteeEmails = jsonRows(row?.vehicleShares).map(
      (share) => (share.invitee_email as string | null) ?? null
    );
    const storageProviders: Record<string, string> = {};
    for (const provider of take<UserProvider>(userProviders, 'providers')) {
      const identity = storageProviderIdentity(provider);
      if (identity) storageProviders[provider.id] = identity;
    }
    return {
      metadata: {
        version: CONFIG.backup.currentVersion,
        timestamp: new Date().toISOString(),
        userId,
        storageProviders,
      },
      vehicles: take(vehicles, 'vehicles'),
      expenses: take(expenses, 'expenses'),
      financing: take(vehicleFinancing, 'financing'),
      insurance: take(insurancePolicies, 'insurance'),
      insuranceTerms: take(insuranceTerms, 'insuranceTerms'),
      insuranceTermVehicles: take(insuranceTermVehicles, 'insuranceTermVehicles'),
      insuranceClaims: take(insuranceClaims, 'insuranceClaims'),
      insuranceCoverages: take(insuranceCoverages, 'insuranceCoverages'),
      insurancePolicyDrivers: take(insurancePolicyDrivers, 'insurancePolicyDrivers'),
      insuranceTermDiscounts: take(insuranceTermDiscounts, 'insuranceTermDiscounts'),
      odometer: take(odometerEntries, 'odometer'),
      photos: take(photos, 'photos'),
      photoRefs: take(photoRefs, 'photoRefs'),
      userPreferences: take(userPreferences, 'userPreferences'),
      syncState: take(syncState, 'syncState'),
      reminders: take(reminders, 'reminders'),
      reminderVehicles: take(reminderVehicles, 'reminderVehicles'),
      reminderNotifications: take(reminderNotifications, 'reminderNotifications'),
      trips: take(trips, 'trips'),
      tripCheckins: take(tripCheckins, 'tripCheckins'),
      vehicleShares: shares.map((share, i) => ({
        ...share,
        ownerId: userId,
        invitedEmail: share.invitedEmail ?? inviteeEmails[i] ?? null,
      })),
      vehicleDrivers: take(vehicleDrivers, 'vehicleDrivers'),
    } as BackupData;
  }

  private async readBackup(db: AppHandle, userId: string): Promise<BackupData> {
    const [
      userVehicles,
      userExpenses,
      userFinancing,
      userInsurance,
      userOdometer,
      userTrips,
      userCheckins,
      userDrivers,
    ] = await Promise.all([
      db.select().from(vehicles).where(ownedVehiclesScope(userId)),
      db.select().from(expenses).where(eq(expenses.userId, userId)),
      db
        .select()
        .from(vehicleFinancing)
        .innerJoin(vehicles, eq(vehicleFinancing.vehicleId, vehicles.id))
        .where(ownedVehiclesScope(userId))
        .then((r) => r.map((x) => x.vehicle_financing)),
      db.select().from(insurancePolicies).where(eq(insurancePolicies.userId, userId)),
      db
        .select()
        .from(odometerEntries)
        .innerJoin(vehicles, eq(odometerEntries.vehicleId, vehicles.id))
        .where(ownedVehiclesScope(userId))
        .then((r) => r.map((x) => x.odometer_entries)),
      db.select().from(trips).where(eq(trips.userId, userId)),
      db.select().from(tripCheckins).where(savedTripCheckins(userId)),
      db
        .select()
        .from(vehicleDrivers)
        .innerJoin(vehicles, eq(vehicleDrivers.vehicleId, vehicles.id))
        .where(ownedVehiclesScope(userId))
        .then((r) => r.map((x) => x.vehicle_drivers)),
    ]);

    const policyIds = userInsurance.map((p) => p.id);
    const userInsuranceTerms =
      policyIds.length > 0
        ? await db.select().from(insuranceTerms).where(inArray(insuranceTerms.policyId, policyIds))
        : [];

    const termIds = userInsuranceTerms.map((t) => t.id);
    const userInsuranceTermVehicles =
      termIds.length > 0
        ? await db
            .select()
            .from(insuranceTermVehicles)
            .where(inArray(insuranceTermVehicles.termId, termIds))
            .orderBy(insuranceTermVehicleSelectionOrder)
        : [];

    const userInsuranceClaims =
      policyIds.length > 0
        ? await db
            .select()
            .from(insuranceClaims)
            .where(inArray(insuranceClaims.policyId, policyIds))
        : [];
    const userPolicyDrivers =
      policyIds.length > 0
        ? await db
            .select()
            .from(insurancePolicyDrivers)
            .where(inArray(insurancePolicyDrivers.policyId, policyIds))
            .orderBy(insurancePolicyDrivers.position)
        : [];
    const [userCoverages, userDiscounts] =
      termIds.length > 0
        ? await Promise.all([
            db.select().from(insuranceCoverages).where(inArray(insuranceCoverages.termId, termIds)),
            db
              .select()
              .from(insuranceTermDiscounts)
              .where(inArray(insuranceTermDiscounts.termId, termIds)),
          ])
        : [[], []];

    const userPhotos = await db.select().from(photos).where(eq(photos.userId, userId));

    const photoIds = userPhotos.map((p) => p.id);
    const userPhotoRefs: (typeof photoRefs.$inferSelect)[] = [];
    for (const batch of chunk(photoIds)) {
      const rows = await db.select().from(photoRefs).where(inArray(photoRefs.photoId, batch));
      userPhotoRefs.push(...rows);
    }
    const storageProviders = await this.storageProviderIdentities(
      db,
      userId,
      userPhotoRefs.map((ref) => ref.providerId)
    );

    const userPreferencesRows = await db
      .select()
      .from(userPreferences)
      .where(eq(userPreferences.userId, userId));
    const syncStateRows = await db.select().from(syncState).where(eq(syncState.userId, userId));

    const userReminders = await db.select().from(reminders).where(eq(reminders.userId, userId));

    const reminderIds = userReminders.map((r) => r.id);
    const userReminderVehicles =
      reminderIds.length > 0
        ? await db
            .select()
            .from(reminderVehicles)
            .where(inArray(reminderVehicles.reminderId, reminderIds))
        : [];

    const userReminderNotifications =
      reminderIds.length > 0
        ? await db
            .select()
            .from(reminderNotifications)
            .where(
              and(
                eq(reminderNotifications.userId, userId),
                inArray(reminderNotifications.reminderId, reminderIds)
              )
            )
        : [];

    const userVehicleShares = (
      await db
        .select({ share: vehicleShares, inviteeEmail: users.email })
        .from(vehicleShares)
        .innerJoin(vehicles, eq(vehicles.id, vehicleShares.vehicleId))
        .leftJoin(users, eq(users.id, vehicleShares.sharedWithId))
        .where(and(ownedVehiclesScope(userId), eq(vehicleShares.status, 'accepted')))
    ).map(({ share, inviteeEmail }) => ({
      ...share,
      ownerId: userId,
      invitedEmail: share.invitedEmail ?? inviteeEmail ?? null,
    }));

    return {
      metadata: {
        version: CONFIG.backup.currentVersion,
        timestamp: new Date().toISOString(),
        userId,
        storageProviders,
      },
      vehicles: userVehicles,
      expenses: userExpenses,
      financing: userFinancing,
      insurance: userInsurance,
      insuranceTerms: userInsuranceTerms,
      insuranceTermVehicles: userInsuranceTermVehicles,
      insuranceClaims: userInsuranceClaims,
      insuranceCoverages: userCoverages,
      insurancePolicyDrivers: userPolicyDrivers,
      insuranceTermDiscounts: userDiscounts,
      odometer: userOdometer,
      photos: userPhotos,
      photoRefs: userPhotoRefs,
      userPreferences: userPreferencesRows,
      syncState: syncStateRows,
      reminders: userReminders,
      reminderVehicles: userReminderVehicles,
      reminderNotifications: userReminderNotifications,
      trips: userTrips,
      tripCheckins: userCheckins,
      vehicleShares: userVehicleShares,
      vehicleDrivers: userDrivers,
    };
  }

  private async storageProviderIdentities(
    db: AppHandle,
    userId: string,
    providerIds: string[]
  ): Promise<Record<string, string>> {
    const identities: Record<string, string> = {};
    for (const batch of chunk([...new Set(providerIds)])) {
      const rows = await db
        .select()
        .from(userProviders)
        .where(and(inArray(userProviders.id, batch), eq(userProviders.userId, userId)));
      for (const row of rows) {
        const identity = storageProviderIdentity(row);
        if (identity) identities[row.id] = identity;
      }
    }
    return identities;
  }
}
