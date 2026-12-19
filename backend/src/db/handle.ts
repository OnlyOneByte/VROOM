import type { AsyncAppDatabase, AsyncHandle, AsyncTransaction } from './async-sqlite';

export type TxMode = 'read' | 'write';

export type AppDb = AsyncAppDatabase;
export type AppTx = AsyncTransaction;
export type AppHandle = AsyncHandle;
