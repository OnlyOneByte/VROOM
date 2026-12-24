import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { CONFIG } from '../../../config';
import { NotFoundError } from '../../../errors';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { seedVehicle } from '../../../test-helpers/seed';
import { handOverSourceOwner, providerForRef } from '../../photos/hand-over-source';
import { queueHandOverCopies } from '../../photos/hand-overs';
import {
  getStorageProviderRegistry,
  storageProviderRegistry,
} from '../../providers/domains/storage/registry';
import { MAX_RETRY_COUNT, processBatch } from '../../providers/sync-worker';
import * as rules from '../hand-over-rules';

const config = CONFIG as { allowFakeStorageProvider: boolean };
const BYTES = 'car-photo-bytes';

let ctx: TestApp;
let car: string;
let member: Invitee;
let theirs: string;
let mine: string;
let previousFake: boolean;

async function connectStorage(userId: string, providerId: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status) VALUES (?, ?, 'storage', 'fake', 'Fake', '', ?, 'active')",
    [providerId, userId, JSON.stringify({ providerRootPath: 'VROOM' })]
  );
  const storage = JSON.stringify({
    defaults: { vehicle_photos: providerId },
    providerCategories: { [providerId]: { vehicle_photos: { enabled: true, folderPath: 'Cars' } } },
  });
  await ctx.sql.run(
    'INSERT INTO user_preferences (user_id, storage_config) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET storage_config = excluded.storage_config',
    [userId, storage]
  );
}

async function storedPhoto(
  id: string,
  vehicleId = car,
  owner = ctx.user.id,
  providerId = mine
): Promise<void> {
  const provider = await storageProviderRegistry.getProvider(providerId, owner);
  const stored = await provider.upload({
    buffer: Buffer.from(BYTES),
    fileName: `${id}.jpg`,
    mimeType: 'image/jpeg',
    entityType: 'vehicle',
    entityId: vehicleId,
    pathHint: 'VROOM/Cars',
  });
  await ctx.sql.run(
    "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, 'vehicle', ?, 'a.jpg', 'image/jpeg', 15)",
    [id, owner, vehicleId]
  );
  await ctx.sql.run(
    "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES (?, ?, ?, ?, 'active')",
    [`ref-${id}`, id, providerId, stored.externalId]
  );
}

async function offer(choices: Record<string, unknown> = {}): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/transfers', {
    vehicleId: car,
    toUserId: member.id,
    copyPhotos: true,
    ...choices,
  });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.id;
}

async function accepted(choices: Record<string, unknown> = {}): Promise<string> {
  const id = await offer(choices);
  const res = await member.request('POST', `/api/v1/transfers/${id}/accept`);
  expect(res.status, await res.clone().text()).toBe(200);
  return id;
}

function thumbnail(request: Invitee['request'], photoId = 'ph-1') {
  return request('GET', `/api/v1/photos/vehicle/${car}/${photoId}/thumbnail`);
}

async function refsOf(photoId = 'ph-1') {
  return ctx.sql.all<{ id: string; provider_id: string; status: string }>(
    'SELECT id, provider_id, status FROM photo_refs WHERE photo_id = ? ORDER BY provider_id',
    [photoId]
  );
}

async function handOvers() {
  return ctx.sql.all<{ ref_id: string }>('SELECT ref_id FROM photo_hand_overs ORDER BY ref_id');
}

beforeEach(async () => {
  previousFake = config.allowFakeStorageProvider;
  config.allowFakeStorageProvider = true;
  ctx = await createTestApp();
  car = await seedVehicle(ctx, { nickname: 'Blue Fit' });
  member = await createInvitee(ctx, 'photo-member', 'Sam');
  await shareCar(ctx, car, member, 'editor');
  const run = crypto.randomUUID();
  mine = `pv-old-${run}`;
  theirs = `pv-new-${run}`;
  await connectStorage(ctx.user.id, mine);
  await connectStorage(member.id, theirs);
  await storedPhoto('ph-1');
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  config.allowFakeStorageProvider = previousFake;
  return ctx.close();
});

describe('handing over a car with its photos', () => {
  test('the new owner gets the photos and can view them before they are copied', async () => {
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status) VALUES ('pv-spare', ?, 'storage', 'fake', 'Spare', '', '{}', 'active')",
      [ctx.user.id]
    );
    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('ref-spare', 'ph-1', 'pv-spare', '', 'pending')"
    );

    await accepted();

    expect(
      await ctx.sql.all('SELECT user_id, created_by FROM photos WHERE id = ?', ['ph-1'])
    ).toEqual([{ user_id: member.id, created_by: ctx.user.id }]);
    expect(await handOvers()).toEqual([{ ref_id: 'ref-ph-1' }]);
    expect((await refsOf()).map((r) => r.id)).toEqual(['ref-ph-1']);
    const res = await thumbnail(member.request);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BYTES);
  });

  test('the old owner who leaves and outsiders cannot view the handed-over photos', async () => {
    const outsider = await createInvitee(ctx, 'photo-outsider', 'Lee');
    await accepted();
    expect((await thumbnail(ctx.authed)).status).toBeGreaterThanOrEqual(403);
    expect((await thumbnail(outsider.request)).status).toBeGreaterThanOrEqual(403);
  });

  test('an offer that copies photos waits until the recipient has photo storage', async () => {
    await ctx.sql.run('DELETE FROM user_providers WHERE id = ?', [theirs]);
    const id = await offer();
    expect((await member.request('POST', `/api/v1/transfers/${id}/accept`)).status).toBe(409);
    expect(await handOvers()).toEqual([]);
    await connectStorage(member.id, theirs);
    expect((await member.request('POST', `/api/v1/transfers/${id}/accept`)).status).toBe(200);
  });

  test('photos stay with the old owner when the offer does not copy them', async () => {
    await accepted({ copyPhotos: false });
    expect(await handOvers()).toEqual([]);
    const ref = { id: 'ref-ph-1', providerId: mine };
    await expect(providerForRef(ref, member.id)).rejects.toThrow(NotFoundError);
  });
});

describe('copying handed-over photos', () => {
  test('the worker copies them to the new owner and lets go of the original', async () => {
    await accepted();
    await processBatch();

    const refs = await refsOf();
    expect(refs).toEqual([{ id: expect.any(String), provider_id: theirs, status: 'active' }]);
    expect(await handOvers()).toEqual([]);
    const res = await thumbnail(member.request);
    expect(await res.text()).toBe(BYTES);
    const original = await storageProviderRegistry.getProvider(mine, ctx.user.id);
    expect((await original.list('VROOM')).length).toBe(1);
  });

  test('the original is removed when the rules say so', async () => {
    const spy = spyOn(rules, 'handOverRules').mockReturnValue({
      ...rules.handOverRules(),
      copiedOriginals: 'delete',
    });
    try {
      await accepted();
      await processBatch();
    } finally {
      spy.mockRestore();
    }
    const original = await storageProviderRegistry.getProvider(mine, ctx.user.id);
    expect(await original.list('VROOM')).toEqual([]);
    expect(await (await thumbnail(member.request)).text()).toBe(BYTES);
  });

  test('the old storage cannot be removed until the copy finishes', async () => {
    await accepted();
    const early = await ctx.authed('DELETE', `/api/v1/providers/${mine}?force=true`);
    expect(early.status).toBe(409);
    await processBatch();
    const later = await ctx.authed('DELETE', `/api/v1/providers/${mine}?force=true`);
    expect(later.status, await later.clone().text()).toBe(204);
  });

  test('a copy goes to other storage when the new owner has no default for it', async () => {
    await ctx.sql.run('UPDATE user_preferences SET storage_config = ? WHERE user_id = ?', [
      JSON.stringify({ defaults: {}, providerCategories: {} }),
      member.id,
    ]);
    await accepted();
    await processBatch();
    expect(await refsOf()).toEqual([
      { id: expect.any(String), provider_id: theirs, status: 'active' },
    ]);
    expect(await handOvers()).toEqual([]);
  });

  test('the old storage can be removed with force once a copy can no longer happen', async () => {
    await accepted();
    await ctx.sql.run("UPDATE user_providers SET status = 'disabled' WHERE id = ?", [theirs]);
    await processBatch();
    expect((await ctx.authed('DELETE', `/api/v1/providers/${mine}`)).status).toBe(409);
    expect((await ctx.authed('DELETE', `/api/v1/providers/${mine}?force=true`)).status).toBe(204);
  });

  test('both people see how the copy is going', async () => {
    async function copies(request: Invitee['request']) {
      const res = await request('GET', '/api/v1/transfers');
      return (await json<DataEnvelope<{ photoCopies: unknown[] }>>(res)).data.photoCopies;
    }
    const id = await accepted();
    const status = (direction: string, personName: string, copying: number, stuck: number) => ({
      transferId: id,
      vehicleId: car,
      vehicleName: 'Blue Fit',
      direction,
      personName,
      copying,
      stuck,
    });
    expect(await copies(member.request)).toEqual([status('incoming', ctx.user.displayName, 1, 0)]);
    expect(await copies(ctx.authed)).toEqual([status('outgoing', 'Sam', 1, 0)]);

    await ctx.sql.run("UPDATE user_providers SET status = 'disabled' WHERE id = ?", [theirs]);
    expect(await copies(member.request)).toEqual([status('incoming', ctx.user.displayName, 0, 1)]);
    expect(await copies(ctx.authed)).toEqual([status('outgoing', 'Sam', 0, 1)]);

    await ctx.sql.run("UPDATE user_providers SET status = 'active' WHERE id = ?", [theirs]);
    await processBatch();
    expect(await copies(member.request)).toEqual([]);
    expect(await copies(ctx.authed)).toEqual([]);
  });

  test('a hand-over that no longer applies is cleared', async () => {
    await accepted();
    const other = await seedVehicle(ctx, { nickname: 'Other' });
    await ctx.sql.run('UPDATE photos SET entity_id = ? WHERE id = ?', [other, 'ph-1']);
    await processBatch();
    expect(await handOvers()).toEqual([]);
    expect((await ctx.authed('DELETE', `/api/v1/providers/${mine}?force=true`)).status).toBe(204);
  });
});

describe('two hand-overs at once', () => {
  async function photoCopies(request: Invitee['request']) {
    const res = await request('GET', '/api/v1/transfers');
    const body = await json<DataEnvelope<{ photoCopies: { vehicleName: string }[] }>>(res);
    return body.data.photoCopies.sort((a, b) => a.vehicleName.localeCompare(b.vehicleName));
  }

  async function created(res: Response): Promise<string> {
    const body = await json<DataEnvelope<{ id: string }>>(res);
    expect(res.status, JSON.stringify(body)).toBe(201);
    return body.data.id;
  }

  async function secondOwnerHandsOver() {
    const owner = await createInvitee(ctx, 'photo-second-owner', 'Kim');
    const truck = await created(
      await owner.request('POST', '/api/v1/vehicles', {
        make: 'Ford',
        model: 'Ranger',
        year: 2020,
        nickname: 'Red Truck',
      })
    );
    const share = await created(
      await owner.request('POST', '/api/v1/shares', {
        vehicleId: truck,
        email: member.email,
        level: 'editor',
      })
    );
    expect((await member.request('POST', `/api/v1/shares/${share}/accept`)).status).toBe(200);
    const storage = `pv-second-${crypto.randomUUID()}`;
    await connectStorage(owner.id, storage);
    await storedPhoto('ph-truck-1', truck, owner.id, storage);
    await storedPhoto('ph-truck-2', truck, owner.id, storage);
    const id = await created(
      await owner.request('POST', '/api/v1/transfers', {
        vehicleId: truck,
        toUserId: member.id,
        copyPhotos: true,
      })
    );
    const res = await member.request('POST', `/api/v1/transfers/${id}/accept`);
    expect(res.status, await res.clone().text()).toBe(200);
    return { owner, truck, id };
  }

  test('each person sees only their own hand-over with the count for each car', async () => {
    const first = await accepted();
    const second = await secondOwnerHandsOver();
    const status = (
      transferId: string,
      vehicleId: string,
      vehicleName: string,
      direction: string,
      personName: string,
      copying: number
    ) => ({ transferId, vehicleId, vehicleName, direction, personName, copying, stuck: 0 });
    const blueFit = (direction: string, personName: string) =>
      status(first, car, 'Blue Fit', direction, personName, 1);
    const redTruck = (direction: string, personName: string) =>
      status(second.id, second.truck, 'Red Truck', direction, personName, 2);

    expect(await photoCopies(member.request)).toEqual([
      blueFit('incoming', ctx.user.displayName),
      redTruck('incoming', 'Kim'),
    ]);
    expect(await photoCopies(ctx.authed)).toEqual([blueFit('outgoing', 'Sam')]);
    expect(await photoCopies(second.owner.request)).toEqual([redTruck('outgoing', 'Sam')]);

    await processBatch();
    expect(await photoCopies(member.request)).toEqual([]);
    expect(await photoCopies(ctx.authed)).toEqual([]);
    expect(await photoCopies(second.owner.request)).toEqual([]);
  });
});

describe('handing the car on again', () => {
  async function offerFrom(from: Invitee, to: string, copyPhotos = true): Promise<string> {
    const res = await from.request('POST', '/api/v1/transfers', {
      vehicleId: car,
      toUserId: to,
      copyPhotos,
    });
    const body = await json<DataEnvelope<{ id: string }>>(res);
    expect(res.status, JSON.stringify(body)).toBe(201);
    return body.data.id;
  }

  test('back to the previous owner before the copy finishes', async () => {
    await accepted({ oldOwnerStays: true });
    const id = await offerFrom(member, ctx.user.id);
    const res = await ctx.authed('POST', `/api/v1/transfers/${id}/accept`);
    expect(res.status, await res.clone().text()).toBe(200);
    await processBatch();
    expect(await ctx.sql.all('SELECT user_id FROM photos WHERE id = ?', ['ph-1'])).toEqual([
      { user_id: ctx.user.id },
    ]);
    expect(await handOvers()).toEqual([]);
    expect(await (await thumbnail(ctx.authed)).text()).toBe(BYTES);
  });

  test('to someone else waits until the copy finishes', async () => {
    const next = await createInvitee(ctx, 'photo-next', 'Ana');
    await shareCar(ctx, car, next, 'editor');
    await connectStorage(next.id, `pv-next-${crypto.randomUUID()}`);
    await accepted();
    const id = await offerFrom(member, next.id);
    expect((await next.request('POST', `/api/v1/transfers/${id}/accept`)).status).toBe(409);
    await processBatch();
    const res = await next.request('POST', `/api/v1/transfers/${id}/accept`);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await (await thumbnail(next.request)).text()).toBe(BYTES);
  });

  async function nextPerson(): Promise<Invitee> {
    const next = await createInvitee(ctx, 'photo-next', 'Ana');
    await shareCar(ctx, car, next, 'editor');
    await connectStorage(next.id, `pv-next-${crypto.randomUUID()}`);
    return next;
  }

  test('to someone else goes ahead once the copy can no longer finish', async () => {
    const next = await nextPerson();
    await accepted();
    const original = await storageProviderRegistry.getProvider(mine, ctx.user.id);
    for (const file of await original.list('VROOM')) {
      await original.delete({ providerType: 'fake', externalId: file.key });
    }
    await processBatch();
    await ctx.sql.run(
      "UPDATE photo_refs SET status = 'failed', retry_count = ? WHERE provider_id = ?",
      [MAX_RETRY_COUNT, theirs]
    );
    const id = await offerFrom(member, next.id);
    const res = await next.request('POST', `/api/v1/transfers/${id}/accept`);
    expect(res.status, await res.clone().text()).toBe(200);
  });

  test('to someone else without the photos does not wait for the copy', async () => {
    const next = await nextPerson();
    await accepted();
    const id = await offerFrom(member, next.id, false);
    const res = await next.request('POST', `/api/v1/transfers/${id}/accept`);
    expect(res.status, await res.clone().text()).toBe(200);
  });
});

describe('backups while photos are being copied', () => {
  test('both people can back up and restore', async () => {
    const { backupService } = await import('../../sync/backup');
    const { restoreService } = await import('../../sync/restore');
    await accepted();
    for (const userId of [member.id, ctx.user.id]) {
      const zip = await backupService.exportAsZip(userId);
      const result = await restoreService.restoreFromBackup(userId, zip, 'replace');
      expect(result.success, JSON.stringify(result)).toBe(true);
    }
    expect(await ctx.sql.all('SELECT user_id FROM photos WHERE id = ?', ['ph-1'])).toEqual([
      { user_id: member.id },
    ]);
    expect(await ctx.sql.all('SELECT vehicle_id FROM vehicle_transfers')).toEqual([
      { vehicle_id: car },
    ]);
    expect(await handOvers()).toEqual([{ ref_id: 'ref-ph-1' }]);
    expect(await (await thumbnail(member.request)).text()).toBe(BYTES);
  });
});

describe("reading a stored copy on another person's storage", () => {
  test('is allowed only for a photo handed over with the car', async () => {
    const id = await accepted();
    const ref = { id: 'ref-ph-1', providerId: mine };
    expect(await handOverSourceOwner('ref-ph-1', member.id)).toBe(ctx.user.id);
    expect(await handOverSourceOwner('ref-ph-1', ctx.user.id)).toBeNull();
    expect((await providerForRef(ref, member.id)).type).toBe('fake');

    await ctx.sql.run("UPDATE vehicle_transfers SET status = 'cancelled' WHERE id = ?", [id]);
    await expect(providerForRef(ref, member.id)).rejects.toThrow(NotFoundError);
  });

  test('is refused once the photo leaves the car', async () => {
    await accepted();
    const other = await seedVehicle(ctx, { nickname: 'Other' });
    await ctx.sql.run('UPDATE photos SET entity_id = ? WHERE id = ?', [other, 'ph-1']);
    expect(await handOverSourceOwner('ref-ph-1', member.id)).toBeNull();
  });

  test('is refused for a stored copy that was not handed over', async () => {
    await accepted();
    const outsider = await createInvitee(ctx, 'photo-other', 'Kim');
    await ctx.sql.run("UPDATE photos SET user_id = ? WHERE id = 'ph-1'", [outsider.id]);
    await expect(providerForRef({ id: 'ref-ph-1', providerId: mine }, outsider.id)).rejects.toThrow(
      NotFoundError
    );
    await ctx.sql.run("UPDATE photos SET user_id = ? WHERE id = 'ph-1'", [member.id]);
    await ctx.sql.run('UPDATE user_providers SET user_id = ? WHERE id = ?', [outsider.id, mine]);
    expect(await handOverSourceOwner('ref-ph-1', member.id)).toBeNull();
  });
});

describe('queueing refs after the car changes owner again', () => {
  async function moveCarAway(): Promise<void> {
    const next = await createInvitee(ctx, 'photo-next-owner', 'Kim');
    await ctx.sql.run('UPDATE vehicles SET user_id = ? WHERE id = ?', [next.id, car]);
  }

  test('no copy ref is queued once the car has moved on', async () => {
    await accepted();
    const registry = getStorageProviderRegistry();
    const lookup = registry.getDefaultProvider.bind(registry);
    const spy = spyOn(registry, 'getDefaultProvider').mockImplementation(async (...args) => {
      await moveCarAway();
      spy.mockRestore();
      return lookup(...args);
    });
    try {
      await queueHandOverCopies(10);
    } finally {
      spy.mockRestore();
    }
    expect((await refsOf()).map((r) => r.provider_id)).toEqual([mine]);
  });

  test('backup refs stop at the first refused write', async () => {
    const backups = [`${theirs}-bk1`, `${theirs}-bk2`];
    for (const id of backups) {
      await ctx.sql.run(
        "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status) VALUES (?, ?, 'storage', 'fake', 'Fake', '', '{}', 'active')",
        [id, member.id]
      );
    }
    const enabled = { vehicle_photos: { enabled: true, folderPath: 'Cars' } };
    const storage = JSON.stringify({
      defaults: { vehicle_photos: theirs },
      providerCategories: Object.fromEntries([theirs, ...backups].map((id) => [id, enabled])),
    });
    await ctx.sql.run('UPDATE user_preferences SET storage_config = ? WHERE user_id = ?', [
      storage,
      member.id,
    ]);
    await accepted();
    const registry = getStorageProviderRegistry();
    const lookup = registry.getBackupProviders.bind(registry);
    const backupSpy = spyOn(registry, 'getBackupProviders').mockImplementation(async (...args) => {
      const found = await lookup(...args);
      await moveCarAway();
      return found;
    });
    const refs = repos().photoRefs;
    const write = refs.createIfCarOwned.bind(refs);
    let backupWrites = 0;
    const writeSpy = spyOn(refs, 'createIfCarOwned').mockImplementation(async (photo, data) => {
      if (backups.includes(data.providerId)) backupWrites++;
      return write(photo, data);
    });
    try {
      await queueHandOverCopies(10);
    } finally {
      backupSpy.mockRestore();
      writeSpy.mockRestore();
    }
    expect(backupWrites).toBe(1);
    expect((await refsOf()).map((r) => r.provider_id)).toEqual([mine]);
  });
});
