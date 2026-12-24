import {
  DATABASES,
  type DatabaseCapabilities,
  type DatabaseDescriptor,
  type DialectName,
  dialectFromUrl,
} from './registry';

export { type DialectName, dialectFromUrl, POSTGRES_URL } from './registry';

export const ACTIVE_DIALECT: DialectName = dialectFromUrl(process.env.DATABASE_URL);

export const ACTIVE_DATABASE: DatabaseDescriptor = DATABASES[ACTIVE_DIALECT];

export function dbCapabilities(): DatabaseCapabilities {
  return ACTIVE_DATABASE.capabilities;
}
