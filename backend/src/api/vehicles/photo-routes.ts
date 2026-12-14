import { Hono } from 'hono';
import { NotFoundError } from '../../errors';
import { authorize, vehicleParam } from '../../permissions/authorize';
import { buildPaginatedResponse } from '../../utils/pagination';
import { commonSchemas, zValidator } from '../../utils/validation';
import { vehicleAccess } from '../../utils/vehicle-access';
import { withoutOwnerIds } from '../drivers/attribution';
import {
  parseUploadedPhoto,
  photoThumbnailResponse,
  photoUploadLimiter,
  withPhotoAuthor,
} from '../photos/helpers';
import {
  deletePhotoForEntity,
  getPhotoServeMetadataForEntity,
  getPhotoThumbnailForEntity,
  ifNoneMatchSatisfies,
  listPhotosForEntity,
  setCoverPhotoForEntity,
  uploadPhotoForEntity,
} from '../photos/photo-service';

// Auth is applied by the parent vehicles router, not here.
const photoRoutes = new Hono();

const ofVehicle = vehicleParam('vehicleId');

photoRoutes.post('/', photoUploadLimiter, authorize(ofVehicle), async (c) => {
  const vehicleId = c.req.param('vehicleId');
  if (!vehicleId) throw new NotFoundError('Vehicle');

  const user = c.get('user');
  const file = await parseUploadedPhoto(c);

  const photo = await uploadPhotoForEntity('vehicle', vehicleId, user.id, file);
  return c.json({ success: true, data: withoutOwnerIds(c, photo) }, 201);
});

photoRoutes.get(
  '/',
  zValidator('query', commonSchemas.pagination),
  authorize(ofVehicle),
  async (c) => {
    const vehicleId = c.req.param('vehicleId');
    if (!vehicleId) throw new NotFoundError('Vehicle');

    const { limit, offset } = c.req.valid('query');
    const user = c.get('user');
    const { ownerId } = await vehicleAccess(c, vehicleId);
    const result = await listPhotosForEntity(
      'vehicle',
      vehicleId,
      user.id,
      { limit, offset },
      ownerId
    );
    const rows = result.data.map((photo) => withoutOwnerIds(c, photo));
    return c.json(buildPaginatedResponse(rows, result.totalCount, limit, offset));
  }
);

photoRoutes.get('/:photoId/thumbnail', authorize(ofVehicle), async (c) => {
  const vehicleId = c.req.param('vehicleId');
  const photoId = c.req.param('photoId');
  if (!vehicleId || !photoId) throw new NotFoundError('Photo');

  const user = c.get('user');
  const { etag, mimeType: storedMimeType } = await getPhotoServeMetadataForEntity(
    'vehicle',
    vehicleId,
    photoId,
    user.id
  );

  if (ifNoneMatchSatisfies(c.req.header('if-none-match'), etag)) {
    // RFC 9110 §15.4.5: a 304 must carry the same validators and caching headers as the 200.
    const headers = photoThumbnailResponse(Buffer.alloc(0), storedMimeType).headers;
    headers.set('ETag', etag);
    return new Response(null, { status: 304, headers });
  }

  const { buffer, mimeType } = await getPhotoThumbnailForEntity(
    'vehicle',
    vehicleId,
    photoId,
    user.id
  );

  const response = photoThumbnailResponse(buffer, mimeType);
  response.headers.set('ETag', etag);
  return response;
});

photoRoutes.put('/:photoId/cover', authorize(ofVehicle), async (c) => {
  const vehicleId = c.req.param('vehicleId');
  const photoId = c.req.param('photoId');
  if (!vehicleId || !photoId) throw new NotFoundError('Photo');

  const user = c.get('user');
  const photo = await setCoverPhotoForEntity('vehicle', vehicleId, photoId, user.id);
  return c.json({ success: true, data: withoutOwnerIds(c, photo) });
});

photoRoutes.delete('/:photoId', authorize(withPhotoAuthor(ofVehicle)), async (c) => {
  const vehicleId = c.req.param('vehicleId');
  const photoId = c.req.param('photoId');
  if (!vehicleId || !photoId) throw new NotFoundError('Photo');

  const user = c.get('user');
  await deletePhotoForEntity('vehicle', vehicleId, photoId, user.id);
  return c.body(null, 204);
});

export { photoRoutes };
