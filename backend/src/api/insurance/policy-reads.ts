import type { SQL } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { rawAll } from '../../db/dialect';
import { minorUnitScale } from '../../utils/money';
import { DEFAULT_CURRENCY } from '../settings/repository';
import {
  assembleItems,
  CLAIMS_LAYOUT,
  type ClaimsScope,
  claimsOf,
  decodeItems,
  POLICY_LAYOUT,
  type PolicyScope,
  policiesStatement,
  policyFingerprint,
} from './read';

export interface PolicyReadOptions {
  claims?: ClaimsScope;
  fingerprint?: boolean;
}

function readStatement(scope: PolicyScope, options: PolicyReadOptions): SQL {
  const layout = options.claims ? CLAIMS_LAYOUT : POLICY_LAYOUT;
  const union = policiesStatement(scope, layout, options.claims);
  if (!options.fingerprint || !('policyId' in scope)) return union;
  return sql`select snap.*, ${policyFingerprint(scope.policyId)} as fp from (${union}) as snap`;
}

export async function readPolicies(scope: PolicyScope, options: PolicyReadOptions = {}) {
  const rows = await rawAll<Record<string, unknown>>(
    appContext().asyncDb,
    readStatement(scope, options)
  );
  const items = decodeItems(rows, options.claims ? CLAIMS_LAYOUT : POLICY_LAYOUT);
  const { policies, currencies } = assembleItems(items);
  return {
    policies,
    items,
    claims: options.claims ? claimsOf(items) : undefined,
    fingerprint: rows[0]?.fp == null ? undefined : String(rows[0].fp),
    scaleOf: (userId: string) => minorUnitScale(currencies.get(userId) ?? DEFAULT_CURRENCY),
  };
}
