import type { Context } from 'hono';
import { photoThumbnailResponse, requestEntityOwner } from './helpers';
import {
  findServablePhoto,
  ifNoneMatchSatisfies,
  photoETag,
  readServedPhotoBytes,
} from './photo-service';

export async function photoThumbnail(
  c: Context,
  entityType: string,
  entityId: string,
  photoId: string
): Promise<Response> {
  const ownerId = await requestEntityOwner(c, entityType, entityId);
  const servable = await findServablePhoto(
    entityType,
    entityId,
    photoId,
    c.get('user').id,
    ownerId
  );
  const { photo } = servable;
  const etag = photoETag(photo);

  if (ifNoneMatchSatisfies(c.req.header('if-none-match'), etag)) {
    // A 304 must repeat the validator and caching headers (RFC 9110 section 15.4.5).
    const headers = photoThumbnailResponse(Buffer.alloc(0), photo.mimeType).headers;
    headers.set('ETag', etag);
    return new Response(null, { status: 304, headers });
  }

  const response = photoThumbnailResponse(await readServedPhotoBytes(servable), photo.mimeType);
  response.headers.set('ETag', etag);
  return response;
}
