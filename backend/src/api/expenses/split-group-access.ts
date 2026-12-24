import type { Context } from 'hono';
import { repos } from '../../app-context';
import type { ExpenseRepository } from './repository';

type SplitGroupAccess = Awaited<ReturnType<ExpenseRepository['getSplitGroupAccessInfo']>>;

const splitGroupLoads = new WeakMap<Context, Promise<SplitGroupAccess>>();

export function splitGroupAccess(c: Context): Promise<SplitGroupAccess> {
  let loading = splitGroupLoads.get(c);
  if (!loading) {
    loading = repos().expenses.getSplitGroupAccessInfo(c.req.param('id') ?? '', c.get('user').id);
    splitGroupLoads.set(c, loading);
  }
  return loading;
}
