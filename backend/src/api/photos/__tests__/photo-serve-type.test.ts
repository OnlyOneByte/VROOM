import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { uploadPhotoForEntity } from '../photo-service';
import { type FakePhotoStorage, installFakePhotoStorage } from './fake-photo-storage';

let ctx: TestApp;
let storage: FakePhotoStorage;
let viewer: Invitee;
let photoId: string;

const PHOTO_BYTES = new Uint8Array([137, 80, 78, 71]);

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, 'veh-1');
  storage = await installFakePhotoStorage(ctx);
  const photo = await uploadPhotoForEntity(
    'vehicle',
    'veh-1',
    ctx.user.id,
    new File([PHOTO_BYTES], 'shot.png', { type: 'image/png' })
  );
  photoId = photo.id;
  viewer = await createInvitee(ctx, 'serve-type-viewer');
  await shareCar(ctx, 'veh-1', viewer, 'viewer');
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  storage.restore();
  ctx.close();
});

const thumbnailPaths = () => [
  `/api/v1/photos/vehicle/veh-1/${photoId}/thumbnail`,
  `/api/v1/vehicles/veh-1/photos/${photoId}/thumbnail`,
];

async function storeType(mimeType: string): Promise<void> {
  await ctx.sql.run('UPDATE photos SET mime_type = ? WHERE id = ?', [mimeType, photoId]);
}

async function serveAsViewer(path: string, headers: Record<string, string> = {}) {
  return ctx.app.request(path, { headers: { Cookie: viewer.cookie, ...headers } });
}

describe('photo serve content type', () => {
  for (const [index, stored] of ['text/html', 'text/javascript', 'image/svg+xml'].entries()) {
    test(`a stored row of an unsupported type is served to a share viewer as an attachment (fixture ${index + 1})`, async () => {
      await storeType(stored);
      for (const path of thumbnailPaths()) {
        const res = await serveAsViewer(path);
        expect(res.status, path).toBe(200);
        expect(res.headers.get('Content-Type'), path).toBe('application/octet-stream');
        expect(res.headers.get('Content-Disposition'), path).toBe('attachment');
        expect(res.headers.get('X-Content-Type-Options'), path).toBe('nosniff');
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(PHOTO_BYTES);
      }
    });
  }

  test('a revalidation of an unsupported row repeats the attachment headers', async () => {
    await storeType('text/html');
    for (const path of thumbnailPaths()) {
      const first = await serveAsViewer(path);
      const etag = first.headers.get('ETag') ?? '';
      const res = await serveAsViewer(path, { 'If-None-Match': etag });
      expect(res.status, path).toBe(304);
      expect(res.headers.get('Content-Type'), path).toBe('application/octet-stream');
      expect(res.headers.get('Content-Disposition'), path).toBe('attachment');
      expect(res.headers.get('X-Content-Type-Options'), path).toBe('nosniff');
    }
  });

  for (const allowed of ['image/png', 'image/jpeg', 'image/webp', 'application/pdf']) {
    test(`an allowed ${allowed} row is served with its own type and inline`, async () => {
      await storeType(allowed);
      for (const path of thumbnailPaths()) {
        const res = await serveAsViewer(path);
        expect(res.status, path).toBe(200);
        expect(res.headers.get('Content-Type'), path).toBe(allowed);
        expect(res.headers.get('Content-Disposition'), path).toBeNull();
        expect(res.headers.get('X-Content-Type-Options'), path).toBe('nosniff');
      }
    });
  }
});
