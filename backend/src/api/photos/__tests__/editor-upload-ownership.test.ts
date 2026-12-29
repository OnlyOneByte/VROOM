import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { validateEntityOwnership } from '../helpers';
import {
  deletePhotoForEntity,
  findServablePhoto,
  listPhotosForEntity,
  readServedPhotoBytes,
  uploadPhotoForEntity,
} from '../photo-service';
import {
  FAKE_PROVIDER_ID,
  type FakePhotoStorage,
  installFakePhotoStorage,
} from './fake-photo-storage';

let ctx: TestApp;
let storage: FakePhotoStorage | null;
let editor: Invitee;

async function openThumbnail(
  entityType: string,
  entityId: string,
  photoId: string,
  userId: string
): Promise<{ buffer: Buffer; mimeType: string }> {
  const ownerId = await validateEntityOwnership(entityType, entityId, userId);
  const servable = await findServablePhoto(entityType, entityId, photoId, userId, ownerId);
  return { buffer: await readServedPhotoBytes(servable), mimeType: servable.photo.mimeType };
}

const receipt = (): File =>
  new File([new Uint8Array([137, 80, 78, 71])], 'receipt.png', { type: 'image/png' });

beforeEach(async () => {
  ctx = await createTestApp();
  storage = null;
  await ctx.sql.run(
    `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('veh-shared', ?, 'Volvo', 'XC40', 2021)`,
    [ctx.user.id]
  );
  await ctx.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount)
     VALUES ('exp-shared', 'veh-shared', ?, 'fuel', 1700000000, 2500)`,
    [ctx.user.id]
  );
  editor = await createInvitee(ctx, 'editor');
  await editor.acceptShare('veh-shared', 'editor');
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  storage?.restore();
  ctx.close();
});

describe("an editor's photo on a shared vehicle belongs to the vehicle owner", () => {
  test("the upload is owned by the owner and stored in the owner's provider", async () => {
    storage = await installFakePhotoStorage(ctx);
    const photo = await uploadPhotoForEntity('expense', 'exp-shared', editor.id, receipt());

    expect(photo.userId).toBe(ctx.user.id);
    const ref = await ctx.sql.get('SELECT provider_id, status FROM photo_refs WHERE photo_id = ?', [
      photo.id,
    ]);
    expect(ref).toEqual({ provider_id: FAKE_PROVIDER_ID, status: 'active' });
  });

  test('both the owner and the editor can list and open it', async () => {
    storage = await installFakePhotoStorage(ctx);
    const photo = await uploadPhotoForEntity('expense', 'exp-shared', editor.id, receipt());

    for (const viewer of [ctx.user.id, editor.id]) {
      const listed = await listPhotosForEntity('expense', 'exp-shared', viewer, {
        limit: 10,
        offset: 0,
      });
      expect(listed.data.map((p) => p.id)).toEqual([photo.id]);
      const thumb = await openThumbnail('expense', 'exp-shared', photo.id, viewer);
      expect(thumb.mimeType).toBe('image/png');
    }
  });

  test("the editor deleting it removes the file from the owner's storage", async () => {
    storage = await installFakePhotoStorage(ctx);
    const photo = await uploadPhotoForEntity('expense', 'exp-shared', editor.id, receipt());
    const { storage_ref } = (await ctx.sql.get(
      'SELECT storage_ref FROM photo_refs WHERE photo_id = ?',
      [photo.id]
    )) as { storage_ref: string };

    await deletePhotoForEntity('expense', 'exp-shared', photo.id, editor.id);

    expect(await ctx.sql.all('SELECT id FROM photos')).toEqual([]);
    await expect(
      storage.provider.download({ providerType: 'fake', externalId: storage_ref })
    ).rejects.toThrow();
  });

  test("an older editor-owned photo stays private to that editor's storage", async () => {
    storage = await installFakePhotoStorage(ctx);
    await ctx.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
       VALUES ('prov-editor', ?, 'storage', 'fake', 'Editor storage', 'unused', 'active')`,
      [editor.id]
    );
    await ctx.sql.run(
      `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
       VALUES ('photo-legacy', ?, 'expense', 'exp-shared', 'old.png', 'image/png', 4)`,
      [editor.id]
    );
    const stored = await storage.provider.upload({
      fileName: 'old.png',
      buffer: Buffer.from([137, 80, 78, 71]),
      mimeType: 'image/png',
      entityType: 'expense',
      entityId: 'exp-shared',
      pathHint: '',
    });
    await ctx.sql.run(
      `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
       VALUES ('ref-legacy', 'photo-legacy', 'prov-editor', ?, 'active')`,
      [stored.externalId]
    );
    const secondEditor = await createInvitee(ctx, 'editor2');
    await secondEditor.acceptShare('veh-shared', 'editor');

    for (const other of [ctx.user.id, secondEditor.id]) {
      await expect(openThumbnail('expense', 'exp-shared', 'photo-legacy', other)).rejects.toThrow(
        'Photo'
      );
      await expect(
        deletePhotoForEntity('expense', 'exp-shared', 'photo-legacy', other)
      ).rejects.toThrow('Photo');
    }
    expect(await ctx.sql.all('SELECT id FROM photo_refs')).toEqual([{ id: 'ref-legacy' }]);

    const ownView = await openThumbnail('expense', 'exp-shared', 'photo-legacy', editor.id);
    expect(ownView.mimeType, 'the uploading editor can still open it').toBe('image/png');
  });

  test('an owner without photo storage gets a clear error, not a silent fallback', async () => {
    await expect(
      uploadPhotoForEntity('expense', 'exp-shared', editor.id, receipt())
    ).rejects.toThrow("This vehicle's owner doesn't have an active photo storage provider");
    expect(await ctx.sql.all('SELECT id FROM photos')).toEqual([]);
  });
});
