import { createId } from '@paralleldrive/cuid2';
import { integer, text } from 'drizzle-orm/sqlite-core';

export const cuidId = () =>
  text('id')
    .primaryKey()
    .$defaultFn(() => createId());

export const booleanFlag = (name: string, defaultValue: boolean) =>
  integer(name, { mode: 'boolean' }).notNull().default(defaultValue);
