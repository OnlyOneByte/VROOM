import type { Context } from 'hono';
import { repos } from '../../app-context';
import { NotFoundError } from '../../errors';
import { deferrable, type ResourceOf } from '../../permissions/authorize';
import type { SplitGroupInfo } from './entry-actions';

const splitGroupLoads = new WeakMap<Context, Promise<SplitGroupInfo | null>>();

export function splitGroupAtCheck(c: Context): Promise<SplitGroupInfo | null> {
  const loading =
    splitGroupLoads.get(c) ??
    repos().expenses.getSplitGroupAccessInfo(c.req.param('id') ?? '', c.get('user').id);
  splitGroupLoads.set(c, loading);
  return loading;
}

export const fromSplitGroup: ResourceOf = async (c) => {
  const group = await splitGroupAtCheck(c);
  if (!group) throw new NotFoundError('Split expense');
  const [only, ...others] = group.authors;
  const entryCreatedBy = others.length === 0 ? (only ?? group.ownerId) : null;
  return group.vehicleIds.map((vehicleId) => ({ kind: 'vehicle', vehicleId, entryCreatedBy }));
};

export const fromReadableSplitGroup: ResourceOf = deferrable(
  (c) => fromSplitGroup(c),
  () => 'mine'
);
