import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { NotFoundError, ValidationError } from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize } from '../../permissions/authorize';
import { zValidator } from '../../utils/validation';
import { fromPolicyOwner, loadedPolicyAtCheck } from './access';
import { policyDetailsSchema, termDetailsSchema } from './details-validation';
import { replacePolicyDetails, replaceTermDetails } from './details-write';
import { ownerPolicyToApi } from './payload';

const routes = new Hono();

const policyParams = z.object({ id: z.string().min(1, 'Insurance policy ID is required') });
const termParams = policyParams.extend({ termId: z.string().min(1, 'Term ID is required') });

async function ownedPolicy(c: Context, id: string) {
  const loaded = await loadedPolicyAtCheck(c, id);
  if (loaded.policy.userId !== c.get('user').id) throw new NotFoundError('Insurance policy');
  return loaded;
}

for (const path of ['/:id/details', '/:id/terms/:termId/details']) {
  routes.use(path, requireAuth, changeTracker);
}

routes.put(
  '/:id/terms/:termId/details',
  zValidator('param', termParams),
  zValidator('json', termDetailsSchema),
  authorize(fromPolicyOwner),
  async (c) => {
    const { id, termId } = c.req.valid('param');
    const input = c.req.valid('json');
    const { policy, scale, currency } = await ownedPolicy(c, id);
    const term = policy.terms.find((t) => t.id === termId);
    if (!term) throw new NotFoundError('Insurance term');
    const cars = new Set(term.vehicles.map((v) => v.vehicleId));
    if (input.coverages?.some((cov) => cov.vehicleId !== null && !cars.has(cov.vehicleId))) {
      throw new ValidationError('That car is not on this term');
    }
    const saved = await replaceTermDetails({ policy, term, scale, currency }, input);
    return c.json({ success: true, data: ownerPolicyToApi(saved, scale) });
  }
);

routes.put(
  '/:id/details',
  zValidator('param', policyParams),
  zValidator('json', policyDetailsSchema),
  authorize(fromPolicyOwner),
  async (c) => {
    const { id } = c.req.valid('param');
    const { policy, scale } = await ownedPolicy(c, id);
    const saved = await replacePolicyDetails(policy, c.req.valid('json'));
    return c.json({ success: true, data: ownerPolicyToApi(saved, scale) });
  }
);

export { routes as insuranceDetailsRoutes };
