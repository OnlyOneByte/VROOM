import { PERMISSION_REGISTRY } from './registry';

export const FULL_ADMIN_PERMISSIONS: readonly string[] = PERMISSION_REGISTRY.list
  .filter((descriptor) => descriptor.scope === 'server' && !descriptor.planned)
  .map((descriptor) => descriptor.id);
