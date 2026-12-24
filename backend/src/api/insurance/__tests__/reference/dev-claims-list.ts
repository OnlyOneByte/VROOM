import { repos } from '../../../../app-context';
import { resolverFor, vehicleResources } from '../../../../permissions/grants';
import { insuranceClaimToApi } from '../../../../utils/money';

export const DEV_SOURCE = '37abb8b:backend/src/api/insurance/routes.ts GET /:id/claims';

export async function devClaimsList(policyId: string, readerId: string) {
  const policy = await repos().insurancePolicies.findById(policyId);
  if (!policy) return null;
  const claims = await repos().insuranceClaims.findByPolicyId(policyId);
  const resolver = await resolverFor(
    readerId,
    vehicleResources(claims.flatMap((cl) => (cl.vehicleId === null ? [] : [cl.vehicleId])))
  );
  const scoped =
    policy.userId === readerId
      ? claims
      : claims.filter(
          (cl) =>
            cl.vehicleId !== null &&
            resolver.can('vehicle.insurance.read', { kind: 'vehicle', vehicleId: cl.vehicleId })
              .allow
        );
  const scale = await repos().preferences.moneyScale(policy.userId);
  return {
    success: true,
    data: scoped.map((cl) => insuranceClaimToApi(cl, scale)),
    count: scoped.length,
  };
}
