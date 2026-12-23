import type { Context, MiddlewareHandler } from 'hono';
import { repos } from '../../app-context';
import { CONFIG } from '../../config';
import type { Expense } from '../../db/schema';
import { ForbiddenError, NotFoundError, ValidationError } from '../../errors';
import { rateLimiter } from '../../middleware';
import { deferrable, type ResourceOf } from '../../permissions/authorize';
import { loadResolver } from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import {
  accessFrom,
  assertMaySeeExpense,
  requireVehicleAccess,
  seesFinancials,
  vehicleAccess,
} from '../../utils/vehicle-access';
import { rowActions, splitActions } from '../expenses/entry-actions';
import { policyDocumentResources } from '../insurance/access';

export const photoUploadLimiter = rateLimiter({
  ...CONFIG.rateLimit.photoUpload,
  keyGenerator: (c) => `photoUpload:${c.get('user').id}`,
});

export async function validateEntityOwnership(
  entityType: string,
  entityId: string,
  userId: string
): Promise<string> {
  switch (entityType) {
    case 'vehicle':
      return (await requireVehicleAccess(entityId, userId)).ownerId;
    case 'insurance_policy': {
      const policy = await repos().insurancePolicies.findById(entityId);
      if (!policy) throw new NotFoundError('Insurance policy');
      return policy.userId;
    }
    case 'insurance_claim': {
      const ownerId = await repos().insuranceClaims.findOwnerUserId(entityId);
      if (!ownerId) throw new NotFoundError('Insurance claim');
      return ownerId;
    }
    case 'expense': {
      const expense = await repos().expenses.findById(entityId);
      if (!expense) throw new NotFoundError('Expense');
      const access = await requireVehicleAccess(expense.vehicleId, userId);
      assertMaySeeExpense(seesFinancials(access), expense);
      return access.ownerId;
    }
    case 'odometer_entry': {
      const entry = await repos().odometer.findById(entityId);
      if (!entry) throw new NotFoundError('Odometer entry');
      return (await requireVehicleAccess(entry.vehicleId, userId)).ownerId;
    }
    default:
      throw new ValidationError(`Unknown entity type: ${entityType}`);
  }
}

async function insuranceDocumentResources(
  c: Context,
  entityType: string,
  entityId: string
): Promise<Resource | Resource[]> {
  if (entityType === 'insurance_policy') return policyDocumentResources(c, entityId);
  const claim = await repos().insuranceClaims.findAccessTarget(entityId);
  if (!claim) throw new NotFoundError('Insurance claim');
  return claim.vehicleId && c.req.method === 'GET'
    ? { kind: 'vehicle', vehicleId: claim.vehicleId }
    : { kind: 'account', userId: claim.ownerId };
}

async function visibleExpense(c: Context, expenseId: string): Promise<Expense> {
  const expense = await repos().expenses.findById(expenseId);
  if (!expense) throw new NotFoundError('Expense');
  const resolver = await loadResolver(c, [{ kind: 'vehicle', vehicleId: expense.vehicleId }]);
  const access = accessFrom(resolver, expense.vehicleId, c.get('user').id);
  if (!access) throw new NotFoundError('Expense');
  assertMaySeeExpense(seesFinancials(access), expense);
  return expense;
}

export async function photoEntityResource(
  c: Context,
  entityType: string,
  entityId: string
): Promise<Resource | Resource[]> {
  switch (entityType) {
    case 'vehicle':
      return { kind: 'vehicle', vehicleId: entityId };
    case 'insurance_policy':
    case 'insurance_claim':
      return insuranceDocumentResources(c, entityType, entityId);
    case 'expense': {
      const expense = await visibleExpense(c, entityId);
      return { kind: 'vehicle', vehicleId: expense.vehicleId };
    }
    case 'odometer_entry': {
      const entry = await repos().odometer.findById(entityId);
      if (!entry) throw new NotFoundError('Odometer entry');
      return { kind: 'vehicle', vehicleId: entry.vehicleId };
    }
    default:
      throw new ValidationError(`Unknown entity type: ${entityType}`);
  }
}

const photoCarBeforeSession = (c: Context): string[] =>
  c.req.param('entityType') === 'vehicle' ? [c.req.param('entityId') ?? ''] : [];

export const fromPhotoEntity: ResourceOf = deferrable(
  (c) => photoEntityResource(c, c.req.param('entityType') ?? '', c.req.param('entityId') ?? ''),
  photoCarBeforeSession
);

export async function checkedEntityOwner(
  c: Context,
  entityType: string,
  entityId: string
): Promise<string | undefined> {
  if (entityType !== 'vehicle') return undefined;
  return (await vehicleAccess(c, entityId)).ownerId;
}

async function mayEditExpense(c: Context, expense: Expense): Promise<boolean> {
  if (!expense.groupId) return rowActions(c, expense)?.canEdit === true;
  const group = await repos().expenses.getSplitGroupAccessInfo(expense.groupId, c.get('user').id);
  if (!group) throw new NotFoundError('Expense');
  await loadResolver(
    c,
    group.vehicleIds.map((vehicleId) => ({ kind: 'vehicle' as const, vehicleId }))
  );
  return splitActions(c, group)(expense).canEdit;
}

export const requireEntryEdit: MiddlewareHandler = async (c, next) => {
  if (c.req.param('entityType') === 'expense') {
    const expense = await visibleExpense(c, c.req.param('entityId') ?? '');
    if (!(await mayEditExpense(c, expense))) throw new ForbiddenError();
  }
  await next();
};

export function withPhotoAuthor(resourceOf: ResourceOf): ResourceOf {
  return async (c) => {
    const resource = await resourceOf(c);
    const photo = await repos().photos.findById(c.req.param('photoId') ?? '');
    const entityType = c.req.param('entityType') ?? 'vehicle';
    const entityId = c.req.param('entityId') ?? c.req.param('vehicleId');
    if (!photo || photo.entityType !== entityType || photo.entityId !== entityId) {
      throw new NotFoundError('Photo');
    }
    if (Array.isArray(resource) || resource.kind !== 'vehicle') return resource;
    return { ...resource, entryCreatedBy: photo.createdBy ?? photo.userId };
  };
}

export async function parseUploadedPhoto(c: Context): Promise<File> {
  const body = await c.req.parseBody().catch(() => {
    throw new ValidationError('Upload the photo as multipart/form-data');
  });
  const file = body.photo;
  if (!file || !(file instanceof File)) {
    throw new ValidationError('No photo file provided');
  }
  return file;
}

// mimeType is client-asserted; nosniff stops the browser from executing uploaded content.
export function photoThumbnailResponse(buffer: Buffer, mimeType: string): Response {
  return new Response(buffer, {
    headers: {
      'Content-Type': mimeType,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
  });
}
