import { AsyncLocalStorage } from 'node:async_hooks';
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { AsyncAppDatabase, AsyncHandle, AsyncTransaction } from './async-sqlite';

export const insideAny = new AsyncLocalStorage<boolean>();

export function inAsyncTransaction(): boolean {
  return insideAny.getStore() === true;
}

export type TxMode = 'read' | 'write';

export type AppDb = AsyncAppDatabase;
export type AppTx = AsyncTransaction;
export type AppHandle = AsyncHandle;
export type AppColumn = SQLiteColumn;
export type AppTable = SQLiteTable;

const TX_MODES: readonly unknown[] = ['read', 'write'] satisfies TxMode[];

export class UnsupportedTransactionOptionError extends Error {
  constructor(option: string) {
    super(`transaction() takes only { mode: 'read' | 'write' }; "${option}" is not supported`);
  }
}

export function checkTransactionOptions(config: { mode?: unknown }): void {
  const unsupported = Object.keys(config).find((key) => key !== 'mode');
  if (unsupported !== undefined) throw new UnsupportedTransactionOptionError(unsupported);
  if (config.mode !== undefined && !TX_MODES.includes(config.mode)) {
    throw new UnsupportedTransactionOptionError(`mode: ${String(config.mode)}`);
  }
}
