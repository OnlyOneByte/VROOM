import { z } from 'zod';
import {
  DATABASES,
  type DatabaseDescriptor,
  type DialectName,
} from '../../../../db/dialect/registry';
import type { Availability, ProviderDescriptor } from '../../descriptor';

export type DatabaseProviderDescriptor = ProviderDescriptor<
  'database',
  Record<string, never>,
  DatabaseDescriptor,
  DatabaseDescriptor['capabilities']
>;

const hidden = (): Availability => 'hidden';

function databaseProvider(name: DialectName): DatabaseProviderDescriptor {
  const database: DatabaseDescriptor = DATABASES[name];
  return {
    capability: 'database',
    label: database.label,
    description: database.description,
    scope: 'server',
    availability: hidden,
    config: { schema: z.strictObject({}), fields: [] },
    secrets: [],
    connect: 'none',
    features: database.capabilities,
    create: () => database,
  };
}

export const DATABASE_PROVIDERS = Object.fromEntries(
  (Object.keys(DATABASES) as DialectName[]).map((name) => [name, databaseProvider(name)])
) as Record<DialectName, DatabaseProviderDescriptor>;
