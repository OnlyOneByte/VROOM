import { eq, sql } from 'drizzle-orm';
import { appContext, repos } from '../../app-context';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { aliasedColumns, decodeAliased, rawAll, rawJsonValue } from '../../db/dialect';
import {
  type SyncState,
  syncState,
  type UserPreferences,
  userPreferences,
  userProviders,
  users,
} from '../../db/schema';

export type ProviderStatusRow = { id: string; providerType: string; status: string };

type StatusRow = Record<string, unknown> & { providers: unknown };

function providerList() {
  const tuple = sql`${userProviders.id}, ${userProviders.providerType}, ${userProviders.status}`;
  const agg =
    ACTIVE_DIALECT === 'pg'
      ? sql`coalesce(json_agg(json_build_array(${tuple})), '[]')`
      : sql`json_group_array(json_array(${tuple}))`;
  return sql`(select ${agg} from ${userProviders} where ${eq(userProviders.userId, users.id)})`;
}

export async function readSyncStatus(userId: string): Promise<{
  settings: UserPreferences;
  state: SyncState;
  providers: ProviderStatusRow[];
}> {
  const [row] = await rawAll<StatusRow>(
    appContext().asyncDb,
    sql`select ${aliasedColumns(userPreferences, 'p')}, ${aliasedColumns(syncState, 's')}, ${providerList()} as providers from ${users} left join ${userPreferences} on ${eq(userPreferences.userId, users.id)} left join ${syncState} on ${eq(syncState.userId, users.id)} where ${eq(users.id, userId)}`
  );
  const settings = row && decodeAliased<UserPreferences>(userPreferences, row, 'p');
  const state = row && decodeAliased<SyncState>(syncState, row, 's');
  const tuples = rawJsonValue<Array<[string, string, string]>>(row?.providers) ?? [];
  return {
    settings: settings?.userId ? settings : await repos().preferences.getOrCreate(userId),
    state: state?.userId ? state : await repos().syncState.getOrCreate(userId),
    providers: tuples.map(([id, providerType, status]) => ({ id, providerType, status })),
  };
}
