import type { AsyncAppDatabase, AsyncHandle, AsyncTransaction } from './async-sqlite';

export type TxMode = 'read' | 'write';

export type AppDb = AsyncAppDatabase;
export type AppTx = AsyncTransaction;
export type AppHandle = AsyncHandle;

export class UnsupportedTransactionOptionError extends Error {
  constructor(option: string) {
    super(`transaction() takes only { mode: 'read' | 'write' }; "${option}" is not supported`);
  }
}

export function checkTransactionOptions(config: object): void {
  const unsupported = Object.keys(config).find((key) => key !== 'mode');
  if (unsupported !== undefined) throw new UnsupportedTransactionOptionError(unsupported);
}
