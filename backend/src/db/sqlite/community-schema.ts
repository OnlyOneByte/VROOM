import { integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { cuidId } from './columns';

export const communityStats = sqliteTable(
  'community_stats',
  {
    id: cuidId(),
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
  (table) => [uniqueIndex('community_stats_scope_bucket_idx').on(table.scope, table.bucketKey)]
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
  (table) => [primaryKey({ columns: [table.scope, table.bucketKey, table.memberTag] })]
);

export type CommunityStat = typeof communityStats.$inferSelect;
export type NewCommunityStat = typeof communityStats.$inferInsert;
