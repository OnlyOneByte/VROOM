import type { SQL } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { insertSelect, rawAll } from '../../db/dialect';
import { insurancePolicies, userPreferences } from '../../db/schema';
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
  ensurePreferencesOf?: string;
}

function ensuredPreferences(policyId: string, userId: string): SQL {
  const ownsPolicy = sql`from ${insurancePolicies} where ${insurancePolicies.id} = ${policyId} and ${insurancePolicies.userId} = ${userId} and not exists (select 1 from ${userPreferences} where ${userPreferences.userId} = ${userId})`;
  return sql`with ensured_preferences as (${insertSelect(userPreferences, { userId }, ownsPolicy)} on conflict do nothing) `;
}

function readStatement(scope: PolicyScope, options: PolicyReadOptions): SQL {
  const layout = options.claims ? CLAIMS_LAYOUT : POLICY_LAYOUT;
  const union = policiesStatement(scope, layout, options.claims);
  if (!('policyId' in scope)) return union;
  const ensure = options.ensurePreferencesOf
    ? ensuredPreferences(scope.policyId, options.ensurePreferencesOf)
    : sql``;
  if (!options.fingerprint) return sql`${ensure}${union}`;
  return sql`${ensure}select snap.*, ${policyFingerprint(scope.policyId)} as fp from (${union}) as snap`;
}

export async function readPolicies(scope: PolicyScope, options: PolicyReadOptions = {}) {
  const rows = await rawAll<Record<string, unknown>>(
    appContext().asyncDb,
    readStatement(scope, options)
  );
  const items = decodeItems(rows, options.claims ? CLAIMS_LAYOUT : POLICY_LAYOUT);
  const { policies, currencies } = assembleItems(items);
  const currencyOf = (userId: string) => currencies.get(userId) ?? DEFAULT_CURRENCY;
  return {
    policies,
    items,
    claims: options.claims ? claimsOf(items) : undefined,
    fingerprint: rows[0]?.fp == null ? undefined : String(rows[0].fp),
    currencyOf,
    scaleOf: (userId: string) => minorUnitScale(currencyOf(userId)),
  };
}
