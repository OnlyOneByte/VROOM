import { definePermissions } from '../../permissions/vocabulary';

export const LOCATION_PERMISSIONS = definePermissions({
  'vehicle.location.read': {
    label: 'See where entries were made',
    scope: 'vehicle',
    sensitive: true,
  },
});
