import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { ValidationError } from '../../../errors';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { logger } from '../../../utils/logger';
import { FULL_CRUD, type StorageRef } from '../../providers/domains/storage/storage-provider';
import { uploadPhotoForEntity } from '../photo-service';
import { type FakePhotoStorage, installFakePhotoStorage } from './fake-photo-storage';

let ctx: TestApp;
let storage: FakePhotoStorage;

beforeEach(async () => {
  ctx = await createTestApp();
  await ctx.sql.run(
    `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('veh-1', ?, 'Toyota', 'Camry', 2022)`,
    [ctx.user.id]
  );
  storage = await installFakePhotoStorage(ctx);
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  storage.restore();
  ctx.close();
});

function jpeg(): File {
  return new File([new Uint8Array([1, 2, 3])], 'receipt.jpg', { type: 'image/jpeg' });
}

async function photoRowCount(): Promise<number> {
  return ((await ctx.sql.get('SELECT COUNT(*) AS n FROM photos')) as { n: number }).n;
}

describe('upload compensates when the DB write fails after the provider upload', () => {
  test('a failed photo_refs insert removes the photo row and the uploaded object, then rethrows', async () => {
    const dbError = new Error('disk I/O error');
    const uploadSpy = spyOn(storage.provider, 'upload');
    const refSpy = spyOn(repos().photoRefs, 'createOnOwnedCar').mockRejectedValueOnce(dbError);

    await expect(uploadPhotoForEntity('vehicle', 'veh-1', ctx.user.id, jpeg())).rejects.toBe(
      dbError
    );

    const uploaded = (await uploadSpy.mock.results[0].value) as StorageRef;
    expect(await storage.provider.getExternalUrl(uploaded)).toBeNull();
    expect(await photoRowCount()).toBe(0);

    refSpy.mockRestore();
    uploadSpy.mockRestore();
  });

  test('a failed compensating delete is logged and the original DB error still reaches the caller', async () => {
    const dbError = new Error('disk I/O error');
    const refSpy = spyOn(repos().photoRefs, 'createOnOwnedCar').mockRejectedValueOnce(dbError);
    const deleteSpy = spyOn(storage.provider, 'delete').mockRejectedValueOnce(
      new Error('network down')
    );
    const warnSpy = spyOn(logger, 'warn');

    await expect(uploadPhotoForEntity('vehicle', 'veh-1', ctx.user.id, jpeg())).rejects.toBe(
      dbError
    );

    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      'Failed to clean up orphaned upload after a DB write error',
      expect.objectContaining({ error: 'network down' })
    );

    warnSpy.mockRestore();
    deleteSpy.mockRestore();
    refSpy.mockRestore();
  });
});

describe('upload refusals are validation errors', () => {
  test('an unsupported file type is a 400 ValidationError and stores nothing', async () => {
    const gif = new File([new Uint8Array([1])], 'a.gif', { type: 'image/gif' });
    const upload = uploadPhotoForEntity('vehicle', 'veh-1', ctx.user.id, gif);
    await expect(upload).rejects.toBeInstanceOf(ValidationError);
    await expect(upload).rejects.toMatchObject({ statusCode: 400 });
    expect(await photoRowCount()).toBe(0);
  });

  test('a PDF to an images-only provider is a 400 ValidationError and stores nothing', async () => {
    Object.assign(storage.provider, { capabilities: { ...FULL_CRUD, arbitraryFiles: false } });
    const pdf = new File([new Uint8Array([1])], 'policy.pdf', { type: 'application/pdf' });
    const upload = uploadPhotoForEntity('vehicle', 'veh-1', ctx.user.id, pdf);
    await expect(upload).rejects.toBeInstanceOf(ValidationError);
    await expect(upload).rejects.toMatchObject({ statusCode: 400 });
    expect(await photoRowCount()).toBe(0);
  });
});
