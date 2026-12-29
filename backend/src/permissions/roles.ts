import { type PermissionRegistry, PermissionRegistryError } from './build-registry';
import { PERMISSION_REGISTRY, type PermissionId } from './registry';
import { type PermissionDescriptor, type PermissionScope, parsePermissionId } from './vocabulary';

export type RoleScope = 'server' | 'vehicle';

export interface RoleTemplate<Id extends string = string> {
  key: string;
  name: string;
  scope: RoleScope;
  permissions: readonly Id[];
}

export const DEMO_ROLE_KEY = 'demo';

export function builtInRoleId(key: string): string {
  return `builtin_${key}`;
}

export const ROLE_REACH: Record<RoleScope, readonly PermissionScope[]> = {
  server: ['server', 'account'],
  vehicle: ['vehicle'],
};

function isDemoVehicleRead(template: RoleTemplate, descriptor: PermissionDescriptor): boolean {
  return (
    template.scope === 'server' &&
    template.key === DEMO_ROLE_KEY &&
    descriptor.scope === 'vehicle' &&
    parsePermissionId(descriptor.id)?.action === 'read'
  );
}

function withinReach(template: RoleTemplate, descriptor: PermissionDescriptor): boolean {
  return (
    ROLE_REACH[template.scope].includes(descriptor.scope) || isDemoVehicleRead(template, descriptor)
  );
}

function validateTemplate(registry: PermissionRegistry, template: RoleTemplate): void {
  for (const id of template.permissions) {
    const descriptor = registry.get(id);
    if (!descriptor) {
      throw new PermissionRegistryError(
        `Role "${template.key}" lists "${id}", which is not a declared permission`
      );
    }
    if (!descriptor.grantable) {
      throw new PermissionRegistryError(
        `Role "${template.key}" lists "${id}", which only the owner holds and no role can grant`
      );
    }
    if (!withinReach(template, descriptor)) {
      throw new PermissionRegistryError(
        `Role "${template.key}" is a ${template.scope} role and can't hold the ${descriptor.scope} permission "${id}"`
      );
    }
  }
}

export function validateRoleTemplates<Id extends string>(
  registry: PermissionRegistry,
  templates: readonly RoleTemplate<Id>[]
): readonly RoleTemplate<Id>[] {
  const keys = new Set<string>();
  for (const template of templates) {
    if (keys.has(template.key)) {
      throw new PermissionRegistryError(`Role "${template.key}" is declared more than once`);
    }
    keys.add(template.key);
    validateTemplate(registry, template);
  }
  return templates;
}

export const GRANTED_PER_PERSON_ONLY: readonly PermissionId[] = ['vehicle.location.read'];

const VIEWER_HIDDEN: readonly PermissionId[] = [
  ...GRANTED_PER_PERSON_ONLY,
  'vehicle.financing.read',
  'vehicle.insurance.read',
  'vehicle.driver_stats.read',
];

const EDITOR_ACTIONS: readonly string[] = ['read', 'write', 'delete_own', 'record', 'read_own'];

const EDITOR_HIDDEN: readonly PermissionId[] = [
  ...VIEWER_HIDDEN,
  'vehicle.write',
  'vehicle.financing.write',
  'vehicle.insurance.write',
];

function buildRoleTemplates(
  registry: PermissionRegistry<PermissionId>
): RoleTemplate<PermissionId>[] {
  const select = (keep: (descriptor: PermissionDescriptor<PermissionId>) => boolean) =>
    registry.list.filter((d) => !d.planned && keep(d)).map((descriptor) => descriptor.id);
  const actionOf = (descriptor: PermissionDescriptor) => parsePermissionId(descriptor.id)?.action;
  const isRead = (descriptor: PermissionDescriptor) => actionOf(descriptor) === 'read';

  const member = select((d) => d.scope === 'account');
  return [
    {
      key: 'admin',
      name: 'Admin',
      scope: 'server',
      permissions: [...select((d) => d.scope === 'server'), ...member],
    },
    { key: 'member', name: 'Member', scope: 'server', permissions: member },
    {
      key: DEMO_ROLE_KEY,
      name: 'Demo',
      scope: 'server',
      permissions: [
        ...select((d) => (d.scope === 'account' || d.scope === 'vehicle') && isRead(d)),
        'account.session.manage',
      ],
    },
    {
      key: 'co_owner',
      name: 'Co-owner',
      scope: 'vehicle',
      permissions: select(
        (d) => d.scope === 'vehicle' && d.grantable && !GRANTED_PER_PERSON_ONLY.includes(d.id)
      ),
    },
    {
      key: 'editor',
      name: 'Editor',
      scope: 'vehicle',
      permissions: select(
        (d) =>
          d.scope === 'vehicle' &&
          d.grantable &&
          EDITOR_ACTIONS.includes(actionOf(d) ?? '') &&
          !EDITOR_HIDDEN.includes(d.id)
      ),
    },
    {
      key: 'viewer',
      name: 'Viewer',
      scope: 'vehicle',
      permissions: [
        ...select((d) => d.scope === 'vehicle' && isRead(d) && !VIEWER_HIDDEN.includes(d.id)),
        'vehicle.driver_stats.read_own',
      ],
    },
  ];
}

export const ROLE_TEMPLATES = validateRoleTemplates(
  PERMISSION_REGISTRY,
  buildRoleTemplates(PERMISSION_REGISTRY)
);
