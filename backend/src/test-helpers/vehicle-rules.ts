import { createMongoAbility, type MongoAbility, type RawRuleOf } from '@casl/ability';
import { type PackRule, unpackRules } from '@casl/ability/extra';

type Ability = MongoAbility<[string, 'all']>;

export type PackedRules = PackRule<RawRuleOf<Ability>>[];

export function rulesAllow(rules: PackedRules | undefined, ...permissions: string[]): boolean {
  const ability = createMongoAbility<Ability>(unpackRules(rules ?? []) as RawRuleOf<Ability>[]);
  return permissions.every((permission) => ability.can(permission, 'all'));
}

export const FINANCIAL_PERMISSIONS = ['vehicle.financing.read', 'vehicle.insurance.read'] as const;
