import { dbCapabilities } from '../../db/dialect/active';

export const insuranceOneStatement = { applies: () => dbCapabilities().oneStatement };
