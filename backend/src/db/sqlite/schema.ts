import { createId } from '@paralleldrive/cuid2';
import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import type { BackupConfig, ProviderDefaults, StorageConfig, UnitPreferences } from '../../types';
import {
  DEFAULT_BACKUP_CONFIG,
  DEFAULT_STORAGE_CONFIG,
  DEFAULT_UNIT_PREFERENCES,
} from '../../types';
import {
  CHARGER_TYPES,
  CHECKIN_KINDS,
  type CheckinSettings,
  COVERAGE_CODES,
  DEFAULT_CHECKIN_SETTINGS,
  LOCATION_PRECISIONS,
  PAYMENT_PLANS,
  SHARE_NOTIFICATION_KINDS,
  type SplitConfig,
  TERM_STATUSES,
  TRANSFER_REMINDER_MODES,
  TRANSFER_STATUSES,
} from '../types';

export const users = sqliteTable(
  'users',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    email: text('email').notNull().unique(),
    displayName: text('display_name').notNull(),
    disabledAt: integer('disabled_at', { mode: 'timestamp' }),
    pendingApprovalAt: integer('pending_approval_at', { mode: 'timestamp' }),
    timeZone: text('time_zone'),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    emailLowerIdx: uniqueIndex('users_email_lower_idx').on(sql`lower(${table.email})`),
  })
);

export const vehicles = sqliteTable(
  'vehicles',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    make: text('make').notNull(),
    model: text('model').notNull(),
    year: integer('year').notNull(),
    vehicleType: text('vehicle_type').notNull().default('gas'),
    vehicleKind: text('vehicle_kind').notNull().default('car'),
    trackFuel: integer('track_fuel', { mode: 'boolean' }).notNull().default(true),
    trackCharging: integer('track_charging', { mode: 'boolean' }).notNull().default(false),
    licensePlate: text('license_plate'),
    nickname: text('nickname'),
    vin: text('vin'),
    initialMileage: integer('initial_mileage'),
    purchasePrice: integer('purchase_price'),
    purchaseDate: integer('purchase_date', { mode: 'timestamp' }),
    unitPreferences: text('unit_preferences', { mode: 'json' })
      .$type<UnitPreferences>()
      .notNull()
      .default(DEFAULT_UNIT_PREFERENCES),
    catalogModelId: text('catalog_model_id'),
    carShareEnabled: integer('car_share_enabled', { mode: 'boolean' }).notNull().default(false),
    carShareRules: text('car_share_rules', { mode: 'json' }).$type<Record<string, unknown>>(),
    archivedAt: integer('archived_at', { mode: 'timestamp' }),
    soldAt: integer('sold_at', { mode: 'timestamp' }),
    salePrice: integer('sale_price'),
    archiveNote: text('archive_note'),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    userIdIdx: index('vehicles_user_id_idx').on(table.userId),
    userLicensePlateIdx: uniqueIndex('vehicles_user_license_plate_idx')
      .on(table.userId, table.licensePlate)
      .where(sql`${table.licensePlate} IS NOT NULL`),
  })
);

export const vehicleDrivers = sqliteTable(
  'vehicle_drivers',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    color: text('color'),
    archivedAt: integer('archived_at', { mode: 'timestamp' }),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    vehicleIdx: index('vehicle_drivers_vehicle_idx').on(table.vehicleId),
    vehicleUserIdx: uniqueIndex('vehicle_drivers_vehicle_user_idx')
      .on(table.vehicleId, table.userId)
      .where(sql`${table.userId} IS NOT NULL`),
  })
);

export interface BackfilledEntry {
  kind: 'trip' | 'reading' | 'expense';
  id: string;
  driverId: string;
}

export const driverBackfills = sqliteTable(
  'driver_backfills',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
    mode: text('mode').notNull(),
    entries: text('entries', { mode: 'json' }).$type<BackfilledEntry[]>().notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    undoneAt: integer('undone_at', { mode: 'timestamp' }),
  },
  (table) => ({
    vehicleIdx: index('driver_backfills_vehicle_idx').on(table.vehicleId, table.createdAt),
  })
);

export const vehicleFinancing = sqliteTable(
  'vehicle_financing',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
    financingType: text('financing_type').notNull().default('loan'),
    provider: text('provider').notNull(),
    originalAmount: integer('original_amount').notNull(),
    apr: real('apr'),
    termMonths: integer('term_months').notNull(),
    startDate: integer('start_date', { mode: 'timestamp' }).notNull(),
    paymentAmount: integer('payment_amount').notNull(),
    paymentFrequency: text('payment_frequency').notNull().default('monthly'),
    paymentDayOfMonth: integer('payment_day_of_month'),
    paymentDayOfWeek: integer('payment_day_of_week'),
    residualValue: integer('residual_value'),
    mileageLimit: integer('mileage_limit'),
    excessMileageFee: integer('excess_mileage_fee'),
    interestMethod: text('interest_method').notNull().default('monthly'),
    firstPaymentDate: integer('first_payment_date', { mode: 'timestamp' }),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    endDate: integer('end_date', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    vehicleIdIdx: index('vf_vehicle_id_idx').on(table.vehicleId),
    activeVehicleIdx: uniqueIndex('vf_active_vehicle_idx')
      .on(table.vehicleId)
      .where(sql`${table.isActive} = 1`),
  })
);

export const insurancePolicies = sqliteTable(
  'insurance_policies',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    company: text('company').notNull(),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    notes: text('notes'),
    policyNumber: text('policy_number'),
    agentName: text('agent_name'),
    agentPhone: text('agent_phone'),
    agentEmail: text('agent_email'),
    claimsPhone: text('claims_phone'),
    roadsidePhone: text('roadside_phone'),
    portalUrl: text('portal_url'),
    renewalReminder: integer('renewal_reminder', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    userIdIdx: index('insurance_policies_user_id_idx').on(table.userId),
  })
);

export const insurancePolicyDrivers = sqliteTable(
  'insurance_policy_drivers',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    policyId: text('policy_id')
      .notNull()
      .references(() => insurancePolicies.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    relationship: text('relationship'),
    excluded: integer('excluded', { mode: 'boolean' }).notNull().default(false),
    position: integer('position').notNull().default(0),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    policyIdx: index('ipd_policy_idx').on(table.policyId),
  })
);

export const insuranceTerms = sqliteTable(
  'insurance_terms',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    policyId: text('policy_id')
      .notNull()
      .references(() => insurancePolicies.id, { onDelete: 'cascade' }),
    startDate: integer('start_date', { mode: 'timestamp' }).notNull(),
    endDate: integer('end_date', { mode: 'timestamp' }).notNull(),
    policyNumber: text('policy_number'),
    coverageDescription: text('coverage_description'),
    deductibleAmount: integer('deductible_amount'),
    coverageLimit: integer('coverage_limit'),
    agentName: text('agent_name'),
    agentPhone: text('agent_phone'),
    agentEmail: text('agent_email'),
    totalCost: integer('total_cost'),
    monthlyCost: integer('monthly_cost'),
    premiumFrequency: text('premium_frequency'),
    paymentAmount: integer('payment_amount'),
    status: text('status', { enum: TERM_STATUSES }).notNull().default('active'),
    cancelledOn: integer('cancelled_on', { mode: 'timestamp' }),
    premiumTotal: integer('premium_total'),
    paymentPlan: text('payment_plan', { enum: PAYMENT_PLANS }),
    firstDueDate: integer('first_due_date', { mode: 'timestamp' }),
    feesTotal: integer('fees_total'),
    refundTotal: integer('refund_total').notNull().default(0),
    policyNumberOverride: text('policy_number_override'),
    coverageNotes: text('coverage_notes'),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    policyIdIdx: index('it_policy_id_idx').on(table.policyId),
    policyEndDateIdx: index('it_policy_end_date_idx').on(table.policyId, table.endDate),
  })
);

export const insuranceTermVehicles = sqliteTable(
  'insurance_term_vehicles',
  {
    termId: text('term_id')
      .notNull()
      .references(() => insuranceTerms.id, { onDelete: 'cascade' }),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
    position: integer('position').notNull().default(0),
    premiumAmount: integer('premium_amount'),
    addedOn: integer('added_on', { mode: 'timestamp' }),
    removedOn: integer('removed_on', { mode: 'timestamp' }),
    lienholder: text('lienholder'),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.termId, table.vehicleId] }),
    vehicleIdx: index('itv_vehicle_idx').on(table.vehicleId),
    positionIdx: index('itv_position_idx').on(table.position),
  })
);

export const insuranceCoverages = sqliteTable(
  'insurance_coverages',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    termId: text('term_id')
      .notNull()
      .references(() => insuranceTerms.id, { onDelete: 'cascade' }),
    vehicleId: text('vehicle_id').references(() => vehicles.id, { onDelete: 'cascade' }),
    code: text('code', { enum: COVERAGE_CODES }).notNull(),
    limitPerPerson: integer('limit_per_person'),
    limitPerAccident: integer('limit_per_accident'),
    limitAmount: integer('limit_amount'),
    limitPerDay: integer('limit_per_day'),
    deductible: integer('deductible'),
    label: text('label'),
    fromBefore: integer('from_before', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    termIdx: index('icov_term_idx').on(table.termId),
    vehicleIdx: index('icov_vehicle_idx').on(table.vehicleId),
    termCodeIdx: uniqueIndex('icov_term_code_idx')
      .on(table.termId, table.code)
      .where(sql`${table.vehicleId} IS NULL AND ${table.code} <> 'other'`),
    termVehicleCodeIdx: uniqueIndex('icov_term_vehicle_code_idx')
      .on(table.termId, table.vehicleId, table.code)
      .where(sql`${table.vehicleId} IS NOT NULL AND ${table.code} <> 'other'`),
  })
);

export const insuranceTermDiscounts = sqliteTable(
  'insurance_term_discounts',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    termId: text('term_id')
      .notNull()
      .references(() => insuranceTerms.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    amount: integer('amount'),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    termIdx: index('itd_term_idx').on(table.termId),
  })
);

export const insuranceClaims = sqliteTable(
  'insurance_claims',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    policyId: text('policy_id')
      .notNull()
      .references(() => insurancePolicies.id, { onDelete: 'cascade' }),
    termId: text('term_id').references(() => insuranceTerms.id, { onDelete: 'set null' }),
    vehicleId: text('vehicle_id').references(() => vehicles.id, { onDelete: 'set null' }),
    claimDate: integer('claim_date', { mode: 'timestamp' }).notNull(),
    claimType: text('claim_type').notNull(),
    description: text('description'),
    status: text('status').notNull().default('filed'),
    payoutAmount: integer('payout_amount'),
    faultDesignation: text('fault_designation'),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    policyIdIdx: index('ic_policy_id_idx').on(table.policyId),
    policyStatusIdx: index('ic_policy_status_idx').on(table.policyId, table.status),
    vehicleIdx: index('ic_vehicle_idx').on(table.vehicleId),
    termIdx: index('ic_term_idx').on(table.termId),
  })
);

export type SplitMethod = 'even' | 'absolute' | 'percentage';

export const expenses = sqliteTable(
  'expenses',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
    category: text('category').notNull(),
    tags: text('tags', { mode: 'json' }).$type<string[]>(),
    date: integer('date', { mode: 'timestamp' }).notNull(),
    mileage: integer('mileage'),
    description: text('description'),
    location: text('location'),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    expenseAmount: integer('expense_amount').notNull(),
    volume: real('volume'),
    fuelType: text('fuel_type'),
    chargerType: text('charger_type', { enum: CHARGER_TYPES }),
    missedFillup: integer('missed_fillup', { mode: 'boolean' }).notNull().default(false),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    paidByDriverId: text('paid_by_driver_id').references(() => vehicleDrivers.id, {
      onDelete: 'set null',
    }),
    groupId: text('group_id'),
    groupTotal: integer('group_total'),
    splitMethod: text('split_method'),
    sourceType: text('source_type'),
    sourceId: text('source_id'),
    clientId: text('client_id'),
    latE6: integer('lat_e6'),
    lngE6: integer('lng_e6'),
    locPrecision: text('loc_precision', { enum: LOCATION_PRECISIONS }),
  },
  (table) => ({
    vehicleDateIdx: index('expenses_vehicle_date_idx').on(table.vehicleId, table.date),
    vehicleCategoryDateIdx: index('expenses_vehicle_category_date_idx').on(
      table.vehicleId,
      table.category,
      table.date
    ),
    categoryDateIdx: index('expenses_category_date_idx').on(table.category, table.date),
    userDateIdx: index('expenses_user_date_idx').on(table.userId, table.date),
    userCategoryDateIdx: index('expenses_user_category_date_idx').on(
      table.userId,
      table.category,
      table.date
    ),
    groupIdx: index('expenses_group_idx').on(table.groupId),
    sourceIdx: index('expenses_source_idx').on(table.sourceType, table.sourceId),
    createdByIdx: index('expenses_created_by_idx').on(table.createdBy),
    userClientIdx: uniqueIndex('expenses_user_client_idx')
      .on(table.userId, table.clientId)
      .where(sql`${table.clientId} IS NOT NULL`),
  })
);

export const userProviders = sqliteTable(
  'user_providers',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    domain: text('domain').notNull(),
    providerType: text('provider_type').notNull(),
    providerAccountId: text('provider_account_id'),
    displayName: text('display_name').notNull(),
    credentials: text('credentials').notNull(),
    config: text('config', { mode: 'json' }),
    status: text('status').notNull().default('active'),
    lastSyncAt: integer('last_sync_at', { mode: 'timestamp' }),
    lastErrorCode: text('last_error_code'),
    lastCheckedAt: integer('last_checked_at', { mode: 'timestamp' }),
    failureCount: integer('failure_count').notNull().default(0),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    userDomainIdx: index('up_user_domain_idx').on(table.userId, table.domain),
    authIdentityIdx: uniqueIndex('up_auth_identity_idx')
      .on(table.providerType, table.providerAccountId)
      .where(sql`${table.domain} = 'auth'`),
  })
);

export const userPreferences = sqliteTable('user_preferences', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  unitPreferences: text('unit_preferences', { mode: 'json' })
    .$type<UnitPreferences>()
    .notNull()
    .default(DEFAULT_UNIT_PREFERENCES),
  currencyUnit: text('currency_unit').notNull().default('USD'),
  themePreference: text('theme_preference').notNull().default('default'),
  language: text('language'),
  businessMileageRate: real('business_mileage_rate').notNull().default(0),
  autoBackupEnabled: integer('auto_backup_enabled', { mode: 'boolean' }).notNull().default(false),
  backupFrequency: text('backup_frequency').notNull().default('weekly'),
  syncOnInactivity: integer('sync_on_inactivity', { mode: 'boolean' }).notNull().default(true),
  syncInactivityMinutes: integer('sync_inactivity_minutes').notNull().default(5),
  storageConfig: text('storage_config', { mode: 'json' })
    .$type<StorageConfig>()
    .default(DEFAULT_STORAGE_CONFIG),
  backupConfig: text('backup_config', { mode: 'json' })
    .$type<BackupConfig>()
    .default(DEFAULT_BACKUP_CONFIG),
  providerDefaults: text('provider_defaults', { mode: 'json' })
    .$type<ProviderDefaults>()
    .default({}),
  communityStatsOptIn: integer('community_stats_opt_in', { mode: 'boolean' })
    .notNull()
    .default(false),
  communityStatsConsentedAt: integer('community_stats_consented_at', { mode: 'timestamp' }),
  communityRegion: text('community_region'),
  locationEnabled: integer('location_enabled', { mode: 'boolean' }).notNull().default(false),
  locationConsentedAt: integer('location_consented_at', { mode: 'timestamp' }),
  locationPrecision: text('location_precision', { enum: LOCATION_PRECISIONS })
    .notNull()
    .default('exact'),
  locationAutoTag: integer('location_auto_tag', { mode: 'boolean' }).notNull().default(false),
  locationRetentionDays: integer('location_retention_days').default(90),
  checkinSettings: text('checkin_settings', { mode: 'json' })
    .$type<CheckinSettings>()
    .notNull()
    .default(DEFAULT_CHECKIN_SETTINGS),
  createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
});

export const syncState = sqliteTable('sync_state', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  lastSyncDate: integer('last_sync_date', { mode: 'timestamp' }),
  lastDataChangeDate: integer('last_data_change_date', { mode: 'timestamp' }),
  lastBackupDate: integer('last_backup_date', { mode: 'timestamp' }),
});

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').notNull().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at'),
    lastSeenAt: integer('last_seen_at'),
    device: text('device'),
    network: text('network'),
    signInMethod: text('sign_in_method'),
    installedApp: integer('installed_app', { mode: 'boolean' }).notNull().default(false),
  },
  (table) => ({
    userIdx: index('sessions_user_idx').on(table.userId),
  })
);

export const auditEvents = sqliteTable(
  'audit_events',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    occurredAt: integer('occurred_at').notNull(),
    actorUserId: text('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    actorKind: text('actor_kind').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    details: text('details'),
  },
  (table) => ({
    occurredIdx: index('audit_events_occurred_idx').on(table.occurredAt),
    targetIdx: index('audit_events_target_idx').on(table.targetType, table.targetId),
    actionIdx: index('audit_events_action_idx').on(table.action, table.occurredAt, table.id),
    actorIdx: index('audit_events_actor_idx').on(table.actorUserId, table.occurredAt, table.id),
  })
);

export const accountEvents = sqliteTable(
  'account_events',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    occurredAt: integer('occurred_at').notNull(),
    device: text('device'),
    network: text('network'),
    signInMethod: text('sign_in_method'),
    count: integer('count'),
    sessionId: text('session_id'),
  },
  (table) => ({
    userTimeIdx: index('account_events_user_time_idx').on(table.userId, table.occurredAt),
  })
);

export const odometerEntries = sqliteTable(
  'odometer_entries',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    odometer: integer('odometer').notNull(),
    recordedAt: integer('recorded_at', { mode: 'timestamp' }).notNull(),
    note: text('note'),
    sourceTripId: text('source_trip_id'),
    driverId: text('driver_id').references(() => vehicleDrivers.id, { onDelete: 'set null' }),
    createdBy: text('created_by'),
    location: text('location'),
    latE6: integer('lat_e6'),
    lngE6: integer('lng_e6'),
    locPrecision: text('loc_precision', { enum: LOCATION_PRECISIONS }),
    clientId: text('client_id'),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    vehicleDateIdx: index('odometer_vehicle_date_idx').on(table.vehicleId, table.recordedAt),
    userDateIdx: index('odometer_user_date_idx').on(table.userId, table.recordedAt),
    userClientIdx: uniqueIndex('odometer_user_client_idx')
      .on(table.userId, table.clientId)
      .where(sql`${table.clientId} IS NOT NULL`),
  })
);

export const trips = sqliteTable(
  'trips',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    startOdometer: integer('start_odometer').notNull(),
    endOdometer: integer('end_odometer').notNull(),
    purpose: text('purpose').notNull(),
    tripDate: integer('trip_date', { mode: 'timestamp' }).notNull(),
    startLocation: text('start_location'),
    endLocation: text('end_location'),
    note: text('note'),
    driverId: text('driver_id').references(() => vehicleDrivers.id, { onDelete: 'set null' }),
    createdBy: text('created_by'),
    startLatE6: integer('start_lat_e6'),
    startLngE6: integer('start_lng_e6'),
    endLatE6: integer('end_lat_e6'),
    endLngE6: integer('end_lng_e6'),
    locPrecision: text('loc_precision', { enum: LOCATION_PRECISIONS }),
    gpsDistanceM: integer('gps_distance_m'),
    startedAt: integer('started_at', { mode: 'timestamp' }),
    endedAt: integer('ended_at', { mode: 'timestamp' }),
    clientId: text('client_id'),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    vehicleDateIdx: index('trips_vehicle_date_idx').on(table.vehicleId, table.tripDate),
    userDateIdx: index('trips_user_date_idx').on(table.userId, table.tripDate),
  })
);

export const tripDrafts = sqliteTable(
  'trip_drafts',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdBy: text('created_by'),
    startOdometer: integer('start_odometer').notNull(),
    purpose: text('purpose').notNull(),
    driverId: text('driver_id').references(() => vehicleDrivers.id, { onDelete: 'set null' }),
    note: text('note'),
    startLocation: text('start_location'),
    startLatE6: integer('start_lat_e6'),
    startLngE6: integer('start_lng_e6'),
    locPrecision: text('loc_precision', { enum: LOCATION_PRECISIONS }),
    startedAt: integer('started_at', { mode: 'timestamp' }).notNull(),
    clientId: text('client_id'),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    vehicleIdx: uniqueIndex('trip_drafts_vehicle_idx').on(table.vehicleId),
  })
);

export const tripCheckins = sqliteTable(
  'trip_checkins',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdBy: text('created_by'),
    tripId: text('trip_id').notNull(),
    recordedAt: integer('recorded_at', { mode: 'timestamp' }).notNull(),
    latE6: integer('lat_e6').notNull(),
    lngE6: integer('lng_e6').notNull(),
    accuracyM: integer('accuracy_m'),
    locPrecision: text('loc_precision', { enum: LOCATION_PRECISIONS }).notNull(),
    kind: text('kind', { enum: CHECKIN_KINDS }).notNull(),
    label: text('label'),
    note: text('note'),
    clientId: text('client_id'),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    tripTimeIdx: index('trip_checkins_trip_time_idx').on(table.tripId, table.recordedAt),
    tripClientIdx: uniqueIndex('trip_checkins_trip_client_idx')
      .on(table.tripId, table.clientId)
      .where(sql`${table.clientId} IS NOT NULL`),
  })
);

export const photos = sqliteTable(
  'photos',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    fileName: text('file_name').notNull(),
    mimeType: text('mime_type').notNull(),
    fileSize: integer('file_size').notNull(),
    isCover: integer('is_cover', { mode: 'boolean' }).notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
    createdBy: text('created_by'),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    entityIdx: index('photos_entity_idx').on(table.entityType, table.entityId),
    userEntityTypeIdx: index('photos_user_entity_type_idx').on(table.userId, table.entityType),
  })
);

export const photoRefs = sqliteTable(
  'photo_refs',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    photoId: text('photo_id')
      .notNull()
      .references(() => photos.id, { onDelete: 'cascade' }),
    providerId: text('provider_id')
      .notNull()
      .references(() => userProviders.id, { onDelete: 'cascade' }),
    storageRef: text('storage_ref').notNull(),
    externalUrl: text('external_url'),
    status: text('status', { enum: ['pending', 'active', 'failed'] })
      .notNull()
      .default('pending'),
    errorMessage: text('error_message'),
    retryCount: integer('retry_count').notNull().default(0),
    syncedAt: integer('synced_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    photoProviderIdx: uniqueIndex('pr_photo_provider_idx').on(table.photoId, table.providerId),
    providerStatusIdx: index('pr_provider_status_idx').on(table.providerId, table.status),
    pendingIdx: index('pr_pending_idx')
      .on(table.status, table.createdAt)
      .where(sql`${table.status} IN ('pending', 'failed') AND ${table.retryCount} < 3`),
  })
);

export const reminders = sqliteTable(
  'reminders',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    type: text('type').notNull(),
    actionMode: text('action_mode').notNull().default('automatic'),
    frequency: text('frequency').notNull(),
    intervalValue: integer('interval_value'),
    intervalUnit: text('interval_unit'),
    triggerMode: text('trigger_mode').notNull().default('time'),
    intervalMileage: integer('interval_mileage'),
    lastServiceOdometer: integer('last_service_odometer'),
    nextDueOdometer: integer('next_due_odometer'),
    startDate: integer('start_date', { mode: 'timestamp' }).notNull(),
    endDate: integer('end_date', { mode: 'timestamp' }),
    timeZone: text('time_zone'),
    // PRAGMA foreign_keys is a no-op inside the migrator's transaction, so table rebuilds must go child-first.
    nextDueDate: integer('next_due_date', { mode: 'timestamp' }),
    expenseCategory: text('expense_category'),
    expenseTags: text('expense_tags', { mode: 'json' }).$type<string[]>(),
    expenseAmount: integer('expense_amount'),
    expenseDescription: text('expense_description'),
    expenseSplitConfig: text('expense_split_config', { mode: 'json' }).$type<SplitConfig>(),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    lastTriggeredAt: integer('last_triggered_at', { mode: 'timestamp' }),
    createdBy: text('created_by'),
    clientId: text('client_id'),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    userActiveDueIdx: index('reminders_user_active_due_idx').on(
      table.userId,
      table.isActive,
      table.nextDueDate
    ),
    userClientIdx: uniqueIndex('reminders_user_client_idx')
      .on(table.userId, table.clientId)
      .where(sql`${table.clientId} IS NOT NULL`),
  })
);

export const reminderVehicles = sqliteTable(
  'reminder_vehicles',
  {
    reminderId: text('reminder_id')
      .notNull()
      .references(() => reminders.id, { onDelete: 'cascade' }),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.reminderId, table.vehicleId] }),
    vehicleIdx: index('rv_vehicle_idx').on(table.vehicleId),
  })
);

export const reminderNotifications = sqliteTable(
  'reminder_notifications',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    reminderId: text('reminder_id')
      .notNull()
      .references(() => reminders.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    dueDate: integer('due_date', { mode: 'timestamp' }),
    dueOdometer: integer('due_odometer'),
    isRead: integer('is_read', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    userUnreadIdx: index('rn_user_unread_idx').on(table.userId, table.isRead),
    // SQLite treats NULLs as distinct in a UNIQUE index, so mileage rows (null dueDate) are not constrained here.
    reminderDueIdx: uniqueIndex('rn_reminder_user_due_idx').on(
      table.reminderId,
      table.userId,
      table.dueDate
    ),
    reminderOdoIdx: uniqueIndex('rn_reminder_user_odo_idx')
      .on(table.reminderId, table.userId, table.dueOdometer)
      .where(sql`${table.dueOdometer} IS NOT NULL`),
  })
);

// Every route that reads a shared vehicle must go through utils/vehicle-access.ts.
export const vehicleShares = sqliteTable(
  'vehicle_shares',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sharedWithId: text('shared_with_id').references(() => users.id, { onDelete: 'cascade' }),
    level: text('level').notNull(),
    status: text('status').notNull().default('pending'),
    invitedEmail: text('invited_email'),
    financialsShownBy: text('financials_shown_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    expiresAt: integer('expires_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    activeShareIdx: uniqueIndex('vehicle_shares_active_idx')
      .on(table.vehicleId, table.sharedWithId)
      .where(sql`status in ('pending','accepted')`),
    pendingInviteIdx: uniqueIndex('vehicle_shares_pending_invite_idx')
      .on(table.vehicleId, table.invitedEmail)
      .where(sql`shared_with_id is null and status = 'pending'`),
    sharedWithIdx: index('vehicle_shares_shared_with_idx').on(table.sharedWithId, table.status),
    ownerIdx: index('vehicle_shares_owner_idx').on(table.ownerId),
    vehicleStatusIdx: index('vehicle_shares_vehicle_status_idx').on(table.vehicleId, table.status),
  })
);

export const shareNotifications = sqliteTable(
  'share_notifications',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: SHARE_NOTIFICATION_KINDS }).notNull(),
    vehicleName: text('vehicle_name').notNull(),
    personId: text('person_id').references(() => users.id, { onDelete: 'set null' }),
    level: text('level'),
    isRead: integer('is_read', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => ({
    userUnreadIdx: index('share_notifications_user_unread_idx').on(table.userId, table.isRead),
    vehicleIdx: index('share_notifications_vehicle_idx').on(table.vehicleId),
  })
);

export const vehicleTransfers = sqliteTable(
  'vehicle_transfers',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    vehicleId: text('vehicle_id').references(() => vehicles.id, { onDelete: 'set null' }),
    vehicleName: text('vehicle_name').notNull(),
    fromUserId: text('from_user_id').references(() => users.id, { onDelete: 'set null' }),
    toUserId: text('to_user_id').references(() => users.id, { onDelete: 'set null' }),
    status: text('status', { enum: TRANSFER_STATUSES }).notNull().default('pending'),
    oldOwnerStays: integer('old_owner_stays', { mode: 'boolean' }).notNull().default(false),
    copyRoles: integer('copy_roles', { mode: 'boolean' }).notNull().default(true),
    reminders: text('reminders', { enum: TRANSFER_REMINDER_MODES }).notNull().default('copy'),
    copyInsuranceCosts: integer('copy_insurance_costs', { mode: 'boolean' })
      .notNull()
      .default(false),
    copyPhotos: integer('copy_photos', { mode: 'boolean' }).notNull().default(false),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
    decidedAt: integer('decided_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    pendingIdx: uniqueIndex('vehicle_transfers_pending_idx')
      .on(table.vehicleId)
      .where(sql`status = 'pending'`),
    toIdx: index('vehicle_transfers_to_idx').on(table.toUserId, table.status),
    fromIdx: index('vehicle_transfers_from_idx').on(table.fromUserId, table.status),
  })
);

export const photoHandOvers = sqliteTable(
  'photo_hand_overs',
  {
    refId: text('ref_id')
      .primaryKey()
      .references(() => photoRefs.id, { onDelete: 'cascade' }),
    transferId: text('transfer_id')
      .notNull()
      .references(() => vehicleTransfers.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    transferIdx: index('photo_hand_overs_transfer_idx').on(table.transferId),
  })
);

export const roles = sqliteTable(
  'roles',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    scope: text('scope', { enum: ['server', 'vehicle'] }).notNull(),
    key: text('key'),
    name: text('name').notNull(),
    color: text('color'),
    builtIn: integer('built_in', { mode: 'boolean' }).notNull().default(false),
    ownerUserId: text('owner_user_id').references(() => users.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    scopeKeyIdx: uniqueIndex('roles_scope_key_idx').on(table.scope, table.key),
    ownerIdx: index('roles_owner_idx').on(table.ownerUserId),
  })
);

export const rolePermissions = sqliteTable(
  'role_permissions',
  {
    roleId: text('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    permission: text('permission').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.roleId, table.permission] }),
  })
);

export const roleAssignments = sqliteTable(
  'role_assignments',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleId: text('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    scopeId: text('scope_id').references(() => vehicles.id, { onDelete: 'cascade' }),
    grantedBy: text('granted_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    userRoleScopeIdx: uniqueIndex('ra_user_role_scope_idx').on(
      table.userId,
      table.roleId,
      table.scopeId
    ),
    serverUserRoleIdx: uniqueIndex('ra_server_user_role_idx')
      .on(table.userId, table.roleId)
      .where(sql`scope_id is null`),
    roleIdx: index('ra_role_idx').on(table.roleId),
    scopeIdx: index('ra_scope_idx').on(table.scopeId),
  })
);

export const permissionOverrides = sqliteTable(
  'permission_overrides',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    scope: text('scope', { enum: ['server', 'vehicle'] }).notNull(),
    scopeId: text('scope_id').references(() => vehicles.id, { onDelete: 'cascade' }),
    permission: text('permission').notNull(),
    effect: text('effect', { enum: ['allow', 'deny'] }).notNull(),
    setBy: text('set_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    userScopePermissionIdx: uniqueIndex('po_user_scope_permission_idx').on(
      table.userId,
      table.scope,
      table.scopeId,
      table.permission
    ),
    serverUserPermissionIdx: uniqueIndex('po_server_user_permission_idx')
      .on(table.userId, table.scope, table.permission)
      .where(sql`scope_id is null`),
    scopeIdx: index('po_scope_idx').on(table.scopeId),
  })
);

export interface CalendarFeedOptions {
  reminders: boolean;
  insurance: boolean;
  loans: boolean;
  vehicleNames: boolean;
  amounts: boolean;
  timeZone?: string;
  locale?: string;
}

export const calendarFeeds = sqliteTable(
  'calendar_feeds',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    options: text('options', { mode: 'json' }).$type<CalendarFeedOptions>().notNull(),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    userIdx: uniqueIndex('cf_user_idx').on(table.userId),
    tokenHashIdx: uniqueIndex('cf_token_hash_idx').on(table.tokenHash),
  })
);

export const pushSubscriptions = sqliteTable(
  'push_subscriptions',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent'),
    failureCount: integer('failure_count').notNull().default(0),
    lastSuccessAt: integer('last_success_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  },
  (table) => ({
    userIdx: index('ps_user_idx').on(table.userId),
    userEndpointIdx: uniqueIndex('ps_user_endpoint_idx').on(table.userId, table.endpoint),
  })
);

export const communityStats = sqliteTable(
  'community_stats',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    scope: text('scope').notNull(),
    metric: text('metric').notNull(),
    bucketKey: text('bucket_key').notNull(),
    catalogModelId: text('catalog_model_id'),
    modelYear: integer('model_year'),
    vehicleType: text('vehicle_type'),
    ageBand: text('age_band'),
    region: text('region'),
    currency: text('currency'),
    unit: text('unit').notNull(),
    nPublished: integer('n_published').notNull(),
    mean: real('mean').notNull(),
    computedAt: integer('computed_at', { mode: 'timestamp' }).notNull(),
    schemaVersion: integer('schema_version').notNull(),
  },
  (table) => ({
    scopeBucketIdx: uniqueIndex('community_stats_scope_bucket_idx').on(
      table.scope,
      table.bucketKey
    ),
  })
);

export const communityRefreshes = sqliteTable('community_refreshes', {
  scope: text('scope').primaryKey(),
  refreshedAt: integer('refreshed_at', { mode: 'timestamp' }).notNull(),
});

export const communityNoiseKeys = sqliteTable('community_noise_keys', {
  scope: text('scope').primaryKey(),
  noiseKey: text('noise_key').notNull(),
});

export const communityReleaseMembers = sqliteTable(
  'community_release_members',
  {
    scope: text('scope').notNull(),
    bucketKey: text('bucket_key').notNull(),
    memberTag: text('member_tag').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.scope, table.bucketKey, table.memberTag] }),
  })
);

export const communityCollector = sqliteTable('community_collector', {
  id: integer('id').primaryKey(),
  url: text('url').notNull(),
  privateKey: text('private_key').notNull(),
  keyId: text('key_id').notNull(),
  lastCreated: integer('last_created').notNull().default(0),
  registeredAt: integer('registered_at', { mode: 'timestamp' }),
  nextUploadAt: integer('next_upload_at', { mode: 'timestamp' }),
  lastUploadAt: integer('last_upload_at', { mode: 'timestamp' }),
  lastUploadStatus: text('last_upload_status'),
  statsEtag: text('stats_etag'),
  statsBody: text('stats_body'),
  statsFetchedAt: integer('stats_fetched_at', { mode: 'timestamp' }),
  addedBy: text('added_by').references(() => users.id, { onDelete: 'set null' }),
  registerFailures: integer('register_failures').notNull().default(0),
  queuedAt: integer('queued_at', { mode: 'timestamp' }),
  lastAttemptAt: integer('last_attempt_at', { mode: 'timestamp' }),
});

export const moneyUnitMigrations = sqliteTable('money_unit_migrations', {
  name: text('name').primaryKey(),
});

export const serverSettings = sqliteTable('server_settings', {
  id: integer('id').primaryKey(),
  signupMode: text('signup_mode').notNull().default('invite'),
  allowedEmailDomains: text('allowed_email_domains').notNull().default(''),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  updatedBy: text('updated_by').references(() => users.id, { onDelete: 'set null' }),
  adminAssignedAt: integer('admin_assigned_at', { mode: 'timestamp' }),
  setupCompletedAt: integer('setup_completed_at', { mode: 'timestamp' }),
  communityStatsMode: text('community_stats_mode'),
  demoGarage: integer('demo_garage', { mode: 'boolean' }),
  privateNetworkAllowlist: text('private_network_allowlist'),
  communityCollectorEnabled: integer('community_collector_enabled', { mode: 'boolean' }),
  communityCollectorUrl: text('community_collector_url'),
  communityCollectorUrlBy: text('community_collector_url_by').references(() => users.id, {
    onDelete: 'set null',
  }),
  aiLlmProviderId: text('ai_llm_provider_id').references(() => userProviders.id, {
    onDelete: 'set null',
  }),
  aiVisionProviderId: text('ai_vision_provider_id').references(() => userProviders.id, {
    onDelete: 'set null',
  }),
  aiMonthlyCap: integer('ai_monthly_cap'),
});

export const serverAiUsage = sqliteTable(
  'server_ai_usage',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    month: text('month').notNull(),
    requests: integer('requests').notNull().default(0),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.userId, table.month] }),
  })
);

export const serverInvites = sqliteTable(
  'server_invites',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    email: text('email').notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
    usedAt: integer('used_at', { mode: 'timestamp' }),
    usedBy: text('used_by').references(() => users.id, { onDelete: 'set null' }),
    revokedAt: integer('revoked_at', { mode: 'timestamp' }),
  },
  (table) => ({
    emailIdx: index('server_invites_email_idx').on(table.email),
  })
);

export type User = typeof users.$inferSelect;

export type Vehicle = typeof vehicles.$inferSelect;
export type NewVehicle = typeof vehicles.$inferInsert;

export type VehicleWithFinancing = Vehicle & {
  financing?: VehicleFinancing;
};

export type VehicleFinancing = typeof vehicleFinancing.$inferSelect;
export type NewVehicleFinancing = typeof vehicleFinancing.$inferInsert;

export type InsurancePolicy = typeof insurancePolicies.$inferSelect;

export type InsuranceTerm = typeof insuranceTerms.$inferSelect;

export type InsuranceTermVehicle = typeof insuranceTermVehicles.$inferSelect;

export type InsuranceClaim = typeof insuranceClaims.$inferSelect;

export type InsuranceCoverage = typeof insuranceCoverages.$inferSelect;

export type InsurancePolicyDriver = typeof insurancePolicyDrivers.$inferSelect;

export type InsuranceTermDiscount = typeof insuranceTermDiscounts.$inferSelect;

export type Expense = typeof expenses.$inferSelect;
export type NewExpense = typeof expenses.$inferInsert;

export type UserPreferences = typeof userPreferences.$inferSelect;
export type NewUserPreferences = typeof userPreferences.$inferInsert;

export type SyncState = typeof syncState.$inferSelect;

export type UserProvider = typeof userProviders.$inferSelect;

export type Session = typeof sessions.$inferSelect;

export type OdometerEntry = typeof odometerEntries.$inferSelect;
export type NewOdometerEntry = typeof odometerEntries.$inferInsert;

export type Trip = typeof trips.$inferSelect;
export type NewTrip = typeof trips.$inferInsert;
export type TripDraft = typeof tripDrafts.$inferSelect;
export type TripCheckin = typeof tripCheckins.$inferSelect;

export type Photo = typeof photos.$inferSelect;
export type NewPhoto = typeof photos.$inferInsert;

export type PhotoRef = typeof photoRefs.$inferSelect;
export type NewPhotoRef = typeof photoRefs.$inferInsert;

export type Reminder = typeof reminders.$inferSelect;
export type NewReminder = typeof reminders.$inferInsert;

export type ReminderVehicle = typeof reminderVehicles.$inferSelect;
export type NewReminderVehicle = typeof reminderVehicles.$inferInsert;

export type ReminderNotification = typeof reminderNotifications.$inferSelect;
export type NewReminderNotification = typeof reminderNotifications.$inferInsert;

export type VehicleShare = typeof vehicleShares.$inferSelect;
export type NewVehicleShare = typeof vehicleShares.$inferInsert;

export type ShareNotification = typeof shareNotifications.$inferSelect;

export type VehicleTransfer = typeof vehicleTransfers.$inferSelect;

export type PushSubscription = typeof pushSubscriptions.$inferSelect;
export type NewPushSubscription = typeof pushSubscriptions.$inferInsert;

export type CommunityStat = typeof communityStats.$inferSelect;
export type NewCommunityStat = typeof communityStats.$inferInsert;
export type CommunityCollectorState = typeof communityCollector.$inferSelect;

export type CalendarFeed = typeof calendarFeeds.$inferSelect;

export type Role = typeof roles.$inferSelect;

export type VehicleDriver = typeof vehicleDrivers.$inferSelect;
