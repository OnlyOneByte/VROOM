import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { CONFIG, parseShareePhotoCap } from '../../../config';
import { PayloadTooLargeError } from '../../../errors';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { type Members, overrideOn, seedCar, seedMembers } from '../../../test-helpers/members';
import { uploadPhotoForEntity } from '../photo-service';
import { type FakePhotoStorage, installFakePhotoStorage } from './fake-photo-storage';

const CAR = 'cap-car';
const OTHER_CAR = 'cap-car-2';
const settings = CONFIG as unknown as { shareePhotoCapBytes: number };
const savedCap = settings.shareePhotoCapBytes;

let ctx: TestApp;
let m: Members;
let storage: FakePhotoStorage;

const image = (bytes: number): File =>
  new File([new Uint8Array(bytes)], 'receipt.png', { type: 'image/png' });

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  await seedCar(ctx, OTHER_CAR);
  m = await seedMembers(ctx, CAR, 'cap');
  await ctx.sql.run(
    `INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email)
     VALUES ('share-cap-2', ?, ?, ?, 'editor', 'accepted', ?)`,
    [OTHER_CAR, ctx.user.id, m.editor.id, m.editor.email]
  );
  storage = await installFakePhotoStorage(ctx);
  settings.shareePhotoCapBytes = 100;
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  settings.shareePhotoCapBytes = savedCap;
  storage.restore();
  ctx.close();
});

describe('SHAREE_PHOTO_CAP_MB', () => {
  test('defaults to 500 MB, takes whole numbers from 0, and refuses anything else', () => {
    for (const raw of [undefined, '', ' ']) expect(parseShareePhotoCap(raw)).toBe(500);
    expect(parseShareePhotoCap('0')).toBe(0);
    expect(parseShareePhotoCap('2048')).toBe(2048);
    for (const raw of ['-1', '1.5', 'lots', '1000001']) {
      expect(() => parseShareePhotoCap(raw)).toThrow('SHAREE_PHOTO_CAP_MB');
    }
  });
});

describe("a shared member's photos are capped in the owner's storage", () => {
  test('uploads up to the cap are kept; the next one is refused with a clear message', async () => {
    await uploadPhotoForEntity('vehicle', CAR, m.editor.id, image(60));
    await uploadPhotoForEntity('vehicle', CAR, m.editor.id, image(40));

    const refused = uploadPhotoForEntity('vehicle', CAR, m.editor.id, image(1));
    await expect(refused).rejects.toBeInstanceOf(PayloadTooLargeError);
    await expect(refused).rejects.toThrow(
      "You've used 100 B of the 100 B you can add to this owner's photo storage."
    );
    expect(
      await ctx.sql.all('SELECT id FROM photos WHERE created_by = ?', [m.editor.id])
    ).toHaveLength(2);
  });

  test('uploads sent at the same time are counted one after another', async () => {
    const results = await Promise.allSettled(
      [1, 2, 3, 4].map(() => uploadPhotoForEntity('vehicle', CAR, m.editor.id, image(40)))
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    const stored = (await ctx.sql.get(
      'SELECT SUM(file_size) AS bytes FROM photos WHERE created_by = ?',
      [m.editor.id]
    )) as { bytes: number };
    expect(stored.bytes).toBe(80);
  });

  test('both upload routes answer 413 with the message', async () => {
    settings.shareePhotoCapBytes = 50;
    await uploadPhotoForEntity('vehicle', CAR, m.editor.id, image(50));
    await ctx.sql.run(
      "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES ('cap-exp', ?, ?, 'fuel', 1700000000, 100)",
      [CAR, ctx.user.id]
    );

    for (const path of [`/api/v1/vehicles/${CAR}/photos`, '/api/v1/photos/expense/cap-exp']) {
      const form = new FormData();
      form.append('photo', image(10));
      const res = await ctx.app.request(path, {
        method: 'POST',
        body: form,
        headers: { Cookie: m.editor.cookie, 'Sec-Fetch-Site': 'same-origin' },
      });

      expect(res.status).toBe(413);
      expect(await res.text()).toContain('of the 50 B you can add to this owner');
    }
  });

  test('a cap of 0 says shared members cannot add photos at all', async () => {
    settings.shareePhotoCapBytes = 0;

    await expect(uploadPhotoForEntity('vehicle', CAR, m.editor.id, image(1))).rejects.toThrow(
      "People a car is shared with can't add photos to its owner's storage on this server."
    );
  });

  test("the cap counts the member's photos across all of that owner's cars", async () => {
    await uploadPhotoForEntity('vehicle', CAR, m.editor.id, image(80));

    await expect(
      uploadPhotoForEntity('vehicle', OTHER_CAR, m.editor.id, image(30))
    ).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  test('each member has their own cap, and the owner has none', async () => {
    await overrideOn(ctx, CAR, m.viewer, 'vehicle.photo.write', 'allow');
    await uploadPhotoForEntity('vehicle', CAR, m.editor.id, image(90));
    await uploadPhotoForEntity('vehicle', CAR, m.viewer.id, image(90));

    await uploadPhotoForEntity('vehicle', CAR, ctx.user.id, image(500));

    expect(await ctx.sql.all('SELECT id FROM photos')).toHaveLength(3);
  });

  test("the owner's share list shows each member's usage against the cap", async () => {
    await uploadPhotoForEntity('vehicle', CAR, m.editor.id, image(70));

    const res = await ctx.authed('GET', '/api/v1/shares/granted');
    type Row = {
      sharedWithId: string;
      vehicleId: string;
      photoBytes: number;
      photoCapBytes: number;
    };
    const rows = (await json<DataEnvelope<Row[]>>(res)).data;
    const usage = rows
      .filter((r) => r.sharedWithId === m.editor.id || r.sharedWithId === m.viewer.id)
      .map((r) => [r.sharedWithId, r.vehicleId, r.photoBytes, r.photoCapBytes]);

    expect(usage.sort()).toEqual(
      [
        [m.editor.id, CAR, 70, 100],
        [m.editor.id, OTHER_CAR, 70, 100],
        [m.viewer.id, CAR, 0, 100],
      ].sort()
    );
  });
});
