import { type DialectName, dialectFromUrl } from './registry';

export { type DialectName, dialectFromUrl, POSTGRES_URL } from './registry';

export const ACTIVE_DIALECT: DialectName = dialectFromUrl(process.env.DATABASE_URL);
