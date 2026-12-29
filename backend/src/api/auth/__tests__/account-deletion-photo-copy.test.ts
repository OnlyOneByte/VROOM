import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appContext } from '../../../app-context';
import * as rowLocks from '../../../db/row-locks';
import { currentTrace, traceStatements } from '../../../db/statement-count';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import type { SqlParam } from '../../../test-helpers/test-sql';
import { chunk, SQLITE_BATCH_SIZE } from '../../../utils/chunk';
import { FakeStorageProvider } from '../../providers/domains/storage/fake-provider';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import type { UploadParams } from '../../providers/domains/storage/storage-provider';
import {
  copyLeaverPhotos,
  copyPhotosForPendingDeletions,
  forgetResumePointsForTests,
  PHOTO_COPY_BATCH,
  rememberResumePointForTests,
} from '../deletion-photo-copy';
import { purgeDueDeletions } from '../deletion-purge';
import { purgeExpiredSessions } from '../session-purge';

const WEEK_SECONDS = 7 * 24 * 60 * 60;
const CAR = 'copy-car';
const PHOTO = 'copy-photo';
const REF = 'copy-photo-ref';
const BYTES = 'handed-over-photo-bytes';
const FILE_NAME = 'secret-receipt-name.jpg';

let ctx: TestApp;
let dueSecond: number;

const atSecond = (second: number) => new Date(second * 1000);
const inGrace = () => atSecond(dueSecond - 3600);
const atDeadline = () => atSecond(dueSecond);

beforeEach(async () => {
  ctx = await createTestApp();
  dueSecond = Math.floor(Date.now() / 1000) + WEEK_SECONDS;
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  ctx.close();
});

async function scheduleLeave(id: string): Promise<void> {
  await ctx.sql.run(
    'UPDATE users SET deletion_requested_at = ?, deletion_due_at = ? WHERE id = ?',
    [dueSecond - WEEK_SECONDS, dueSecond, id]
  );
}

async function stillThere(id: string): Promise<boolean> {
  return (await ctx.sql.get('SELECT id FROM users WHERE id = ?', [id])) !== null;
}

interface AuditRow {
  target_id: string;
  actor_kind: string;
  actor_user_id: string | null;
  details: string | null;
}

const droppedAudits = () =>
  ctx.sql.all<AuditRow>(
    "SELECT target_id, actor_kind, actor_user_id, details FROM audit_events WHERE action = 'account.photos_dropped' ORDER BY target_id"
  );

const deletedAudits = (id: string) =>
  ctx.sql.all(
    "SELECT id FROM audit_events WHERE action = 'account.deleted' AND target_type = 'user' AND target_id = ?",
    [id]
  );

const refsOf = (photoId: string) =>
  ctx.sql.all<{ provider_id: string; status: string }>(
    'SELECT provider_id, status FROM photo_refs WHERE photo_id = ? ORDER BY provider_id, status',
    [photoId]
  );

const leaveRequest = () => ({ id: ctx.user.id, dueAt: atDeadline() });

describe('photos on a car handed over before the account leaves', () => {
  const buckets = new Map<string, FakeStorageProvider>();
  const opened: [string, string][] = [];
  let createInstance: ReturnType<typeof spyOn>;
  let member: Invitee;
  let leaving: string;
  let receiving: string;

  async function addStorage(userId: string, providerId: string): Promise<void> {
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status) VALUES (?, ?, 'storage', 's3', 'Bucket', '', ?, 'active')",
      [
        providerId,
        userId,
        JSON.stringify({
          endpoint: 'https://s3.example.com',
          bucket: 'b',
          providerRootPath: 'VROOM',
        }),
      ]
    );
  }

  async function connectStorage(userId: string, providerId: string): Promise<void> {
    await addStorage(userId, providerId);
    const storage = JSON.stringify({
      defaults: { vehicle_photos: providerId },
      providerCategories: {
        [providerId]: { vehicle_photos: { enabled: true, folderPath: 'Cars' } },
      },
    });
    await ctx.sql.run(
      'INSERT INTO user_preferences (user_id, storage_config) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET storage_config = excluded.storage_config',
      [userId, storage]
    );
  }

  const bucket = (providerId: string) => {
    const found = buckets.get(providerId) ?? new FakeStorageProvider();
    buckets.set(providerId, found);
    return found;
  };

  async function photoInLeavingStorage(): Promise<string> {
    const stored = await bucket(leaving).upload({
      buffer: Buffer.from(BYTES),
      fileName: FILE_NAME,
      mimeType: 'image/jpeg',
      entityType: 'vehicle',
      entityId: CAR,
      pathHint: 'VROOM/Cars',
    });
    await ctx.sql.run(
      "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, 'vehicle', ?, ?, 'image/jpeg', 23)",
      [PHOTO, ctx.user.id, CAR, FILE_NAME]
    );
    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES (?, ?, ?, ?, 'active')",
      [REF, PHOTO, leaving, stored.externalId]
    );
    return stored.externalId;
  }

  async function handOverTheCar(): Promise<void> {
    const offer = await ctx.authed('POST', '/api/v1/transfers', {
      vehicleId: CAR,
      toUserId: member.id,
      copyPhotos: true,
    });
    expect(offer.status, await offer.clone().text()).toBe(201);
    const offerId = (await json<DataEnvelope<{ id: string }>>(offer)).data.id;
    const accepted = await member.request('POST', `/api/v1/transfers/${offerId}/accept`);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
  }

  const thumbnail = () => member.request('GET', `/api/v1/photos/vehicle/${CAR}/${PHOTO}/thumbnail`);

  const providerRows = () =>
    ctx.sql.all(
      'SELECT id, user_id, credentials, config, status FROM user_providers WHERE id IN (?, ?) ORDER BY id',
      [leaving, receiving]
    );

  let leavingKey: string;

  beforeEach(async () => {
    buckets.clear();
    opened.length = 0;
    createInstance = spyOn(getStorageProviderRegistry(), 'createProviderInstance');
    createInstance.mockImplementation(async (row: { id: string; userId: string }) => {
      opened.push([row.id, row.userId]);
      return bucket(row.id);
    });
    await seedCar(ctx, CAR);
    member = await createInvitee(ctx, 'copy-recipient');
    await shareCar(ctx, CAR, member, 'editor');
    const run = crypto.randomUUID();
    leaving = `copy-leaving-${run}`;
    receiving = `copy-receiving-${run}`;
    await connectStorage(ctx.user.id, leaving);
    await connectStorage(member.id, receiving);
    leavingKey = await photoInLeavingStorage();
    await handOverTheCar();
    await scheduleLeave(ctx.user.id);
  });

  afterEach(() => {
    createInstance.mockRestore();
  });

  test('after the grace copy and the purge, the recipient reads the copied bytes through their photo endpoint', async () => {
    expect(await copyPhotosForPendingDeletions(inGrace())).toBe(1);

    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
    expect(
      (await bucket(leaving).download({ providerType: 'fake', externalId: leavingKey })).toString()
    ).toBe(BYTES);

    const tally = await purgeDueDeletions(atDeadline());
    expect(tally.purged).toBe(1);
    expect(await stillThere(ctx.user.id)).toBe(false);
    const res = await thumbnail();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BYTES);
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
    expect(await droppedAudits()).toEqual([]);
  });

  test('the daily cleanup job runs the grace copy for an account still inside its grace period', async () => {
    await purgeExpiredSessions();

    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
  });

  test('a copy left for the purge gets its attempt there, and the account goes', async () => {
    expect((await purgeDueDeletions(atDeadline())).purged).toBe(1);

    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
    expect(await (await thumbnail()).text()).toBe(BYTES);
  });

  test('a copy that fails at the purge rolls it back and leaves everything as it was, then the next run purges', async () => {
    const failing = spyOn(bucket(receiving), 'upload').mockRejectedValue(
      new Error('quota exceeded')
    );
    const snapshot = async () => ({
      user: await ctx.sql.all(
        'SELECT id, deletion_requested_at, deletion_due_at FROM users WHERE id = ?',
        [ctx.user.id]
      ),
      providers: await providerRows(),
      refs: await ctx.sql.all('SELECT * FROM photo_refs ORDER BY id'),
      photos: await ctx.sql.all('SELECT * FROM photos ORDER BY id'),
    });
    const before = await snapshot();

    const blocked = await purgeDueDeletions(atDeadline());

    expect(blocked.photos_elsewhere).toBe(1);
    expect(blocked.purged).toBe(0);
    expect(await snapshot()).toEqual(before);
    expect(await deletedAudits(ctx.user.id)).toEqual([]);
    expect(await droppedAudits()).toEqual([]);

    failing.mockRestore();
    expect((await purgeDueDeletions(atDeadline())).purged).toBe(1);
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
  });

  test('re-running the copy makes no provider call and changes no row', async () => {
    await copyPhotosForPendingDeletions(inGrace());
    const refs = await ctx.sql.all('SELECT * FROM photo_refs ORDER BY id');
    const calls = createInstance.mock.calls.length;
    const uploads = spyOn(bucket(receiving), 'upload');
    const downloads = spyOn(bucket(leaving), 'download');

    expect(await copyPhotosForPendingDeletions(inGrace())).toBe(0);
    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

    expect(createInstance.mock.calls.length).toBe(calls);
    expect(uploads).not.toHaveBeenCalled();
    expect(downloads).not.toHaveBeenCalled();
    expect(await ctx.sql.all('SELECT * FROM photo_refs ORDER BY id')).toEqual(refs);
  });

  test("opens each storage only as its own owner's, and never writes a provider row", async () => {
    const before = await providerRows();

    await copyPhotosForPendingDeletions(inGrace());

    expect(opened.length).toBeGreaterThan(0);
    expect([...new Set(opened.map(([id, owner]) => `${id}|${owner}`))].sort()).toEqual(
      [`${leaving}|${ctx.user.id}`, `${receiving}|${member.id}`].sort()
    );
    expect(await providerRows()).toEqual(before);
  });

  test("replaces a pending hand-over ref at the recipient's storage, leaving one ref", async () => {
    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('copy-pending', ?, ?, '', 'pending')",
      [PHOTO, receiving]
    );

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(1);

    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
  });

  test('a copy that loses to another copy removes its own upload and leaves the ref alone', async () => {
    const store = bucket(receiving);
    const realUpload = store.upload.bind(store);
    let uploadedKey = '';
    spyOn(store, 'upload').mockImplementation(async (params: UploadParams) => {
      const stored = await realUpload(params);
      uploadedKey = stored.externalId;
      await ctx.sql.run(
        "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('copy-won', ?, ?, 'VROOM/won.jpg', 'active')",
        [PHOTO, receiving]
      );
      return stored;
    });

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

    expect(uploadedKey).not.toBe('');
    await expect(
      store.download({ providerType: 'fake', externalId: uploadedKey })
    ).rejects.toThrow();
    expect(await refsOf(PHOTO)).toEqual([
      { provider_id: leaving, status: 'active' },
      { provider_id: receiving, status: 'active' },
    ]);
  });
  async function photoOnTheCar(photoId: string, refId: string, providerId: string): Promise<void> {
    const stored = await bucket(providerId).upload({
      buffer: Buffer.from(BYTES),
      fileName: FILE_NAME,
      mimeType: 'image/jpeg',
      entityType: 'vehicle',
      entityId: CAR,
      pathHint: 'VROOM/Cars',
    });
    await ctx.sql.run(
      "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, 'vehicle', ?, ?, 'image/jpeg', 23) ON CONFLICT (id) DO NOTHING",
      [photoId, member.id, CAR, FILE_NAME]
    );
    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES (?, ?, ?, ?, 'active')",
      [refId, photoId, providerId, stored.externalId]
    );
  }

  async function moveTheCarTo(userId: string): Promise<void> {
    await ctx.sql.run('UPDATE vehicles SET user_id = ? WHERE id = ?', [userId, CAR]);
    await ctx.sql.run('UPDATE photos SET user_id = ? WHERE entity_id = ?', [userId, CAR]);
  }

  async function handOverAgain(next: Invitee): Promise<void> {
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES (?, ?, ?, ?, 'editor', 'accepted', ?)",
      [`share-${CAR}-${next.id}`, CAR, member.id, next.id, next.email]
    );
    const offer = await member.request('POST', '/api/v1/transfers', {
      vehicleId: CAR,
      toUserId: next.id,
      copyPhotos: true,
    });
    expect(offer.status, await offer.clone().text()).toBe(201);
    const offerId = (await json<DataEnvelope<{ id: string }>>(offer)).data.id;
    const accepted = await next.request('POST', `/api/v1/transfers/${offerId}/accept`);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
  }

  test("the copy replaces the leaver's ref with a new one, so the car can be handed on with its photos", async () => {
    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(1);
    const [copy] = await ctx.sql.all<{ id: string }>(
      'SELECT id FROM photo_refs WHERE photo_id = ?',
      [PHOTO]
    );
    expect(copy?.id).not.toBe(REF);
    expect(await ctx.sql.all('SELECT ref_id FROM photo_hand_overs')).toEqual([]);

    const next = await createInvitee(ctx, 'copy-next');
    await connectStorage(next.id, `${receiving}-next`);
    await handOverAgain(next);

    expect(await ctx.sql.all('SELECT ref_id FROM photo_hand_overs')).toEqual([
      { ref_id: copy?.id },
    ]);
    const res = await next.request('GET', `/api/v1/photos/vehicle/${CAR}/${PHOTO}/thumbnail`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BYTES);
  });

  test("a hand-over cleanup still holding the leaver's ref id cannot remove the copy", async () => {
    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(1);

    await ctx.sql.run('DELETE FROM photo_refs WHERE id IN (?)', [REF]);

    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
  });

  test('a car that changes hands while its photo downloads is not written to the former owner', async () => {
    const next = await createInvitee(ctx, 'copy-next');
    const source = bucket(leaving);
    const realDownload = source.download.bind(source);
    spyOn(source, 'download').mockImplementation(async (...args) => {
      await moveTheCarTo(next.id);
      return realDownload(...args);
    });
    const uploads = spyOn(bucket(receiving), 'upload');

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

    expect(uploads).not.toHaveBeenCalled();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  test('a car that changes hands during the upload keeps its ref at the leaving storage and the upload is removed', async () => {
    const next = await createInvitee(ctx, 'copy-next');
    const store = bucket(receiving);
    const realUpload = store.upload.bind(store);
    let uploadedKey = '';
    spyOn(store, 'upload').mockImplementation(async (params: UploadParams) => {
      const stored = await realUpload(params);
      uploadedKey = stored.externalId;
      await moveTheCarTo(next.id);
      return stored;
    });

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

    expect(uploadedKey).not.toBe('');
    await expect(
      store.download({ providerType: 'fake', externalId: uploadedKey })
    ).rejects.toThrow();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  const moveTheBucket = () =>
    ctx.sql.run('UPDATE user_providers SET config = ? WHERE id = ?', [
      JSON.stringify({
        endpoint: 'https://s3.example.com',
        bucket: 'other',
        providerRootPath: 'VROOM',
      }),
      receiving,
    ]);

  test.each([
    ['upload', false],
    ['read-back', true],
  ])(
    "storage whose settings change during the %s doesn't take the ref, and the upload is removed",
    async (_, duringReadBack) => {
      const store = bucket(receiving);
      const realUpload = store.upload.bind(store);
      const realDownload = store.download.bind(store);
      let uploadedKey = '';
      spyOn(store, 'upload').mockImplementation(async (params: UploadParams) => {
        const stored = await realUpload(params);
        uploadedKey = stored.externalId;
        if (!duringReadBack) await moveTheBucket();
        return stored;
      });
      const readBacks = spyOn(store, 'download').mockImplementationOnce(async (...args) => {
        await moveTheBucket();
        return realDownload(...args);
      });

      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

      expect(readBacks).toHaveBeenCalledTimes(duringReadBack ? 1 : 0);
      await expect(
        realDownload({ providerType: 'fake', externalId: uploadedKey })
      ).rejects.toThrow();
      expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
    }
  );

  test.each([
    ['a pending ref with no key', 'pending', ''],
    ['a failed ref with no key', 'failed', ''],
    ['a failed ref', 'failed', 'VROOM/Cars/never-stored.jpg'],
    ['an active ref with no key', 'active', ''],
  ])(
    '%s on the leaving storage is never copied, so the recipient reads the real photo',
    async (_, status, storageRef) => {
      const backfill = `${leaving}-backfill`;
      await addStorage(ctx.user.id, backfill);
      await ctx.sql.run(
        "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('a-backfill-ref', ?, ?, ?, ?)",
        [PHOTO, backfill, storageRef, status]
      );
      const folderPage = spyOn(bucket(backfill), 'download').mockResolvedValue(
        Buffer.from('<html>folder listing</html>')
      );

      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(1);

      expect(folderPage).not.toHaveBeenCalled();
      expect(await refsOf(PHOTO)).toEqual(
        [
          { provider_id: backfill, status },
          { provider_id: receiving, status: 'active' },
        ].sort((a, b) => a.provider_id.localeCompare(b.provider_id))
      );
      expect((await purgeDueDeletions(atDeadline())).purged).toBe(1);
      const res = await thumbnail();
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(BYTES);
    }
  );

  const replaceTheSource = (change: string) =>
    ctx.sql.run(`UPDATE photo_refs SET ${change} WHERE id = ?`, [REF]);

  const sourceChanges: [string, string, string, string | null][] = [
    ['names another object', "storage_ref = 'VROOM/Cars/replaced.jpg'", 'active', null],
    ['is no longer active', "status = 'pending', storage_ref = ''", 'pending', ''],
    ['turns failed but keeps the downloaded key', "status = 'failed'", 'failed', 'downloaded'],
    ['turns pending but keeps the downloaded key', "status = 'pending'", 'pending', 'downloaded'],
  ];

  const sourceRef = () =>
    ctx.sql.all('SELECT id, provider_id, status, storage_ref FROM photo_refs WHERE photo_id = ?', [
      PHOTO,
    ]);

  const sourceAfter = (status: string, key: string | null) => [
    {
      id: REF,
      provider_id: leaving,
      status,
      storage_ref: key === 'downloaded' ? leavingKey : (key ?? 'VROOM/Cars/replaced.jpg'),
    },
  ];

  test.each(sourceChanges)(
    'a source ref that %s once its bytes are downloaded is not uploaded',
    async (_, change, status, key) => {
      const source = bucket(leaving);
      const realDownload = source.download.bind(source);
      spyOn(source, 'download').mockImplementation(async (...args) => {
        const bytes = await realDownload(...args);
        await replaceTheSource(change);
        return bytes;
      });
      const uploads = spyOn(bucket(receiving), 'upload');

      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

      expect(uploads).not.toHaveBeenCalled();
      expect(await sourceRef()).toEqual(sourceAfter(status, key));
    }
  );

  test.each(sourceChanges)(
    'a source ref that %s during the read-back is not repointed, and the upload is removed',
    async (_, change, status, key) => {
      const store = bucket(receiving);
      const realUpload = store.upload.bind(store);
      const realDownload = store.download.bind(store);
      let uploadedKey = '';
      spyOn(store, 'upload').mockImplementation(async (params: UploadParams) => {
        const stored = await realUpload(params);
        uploadedKey = stored.externalId;
        return stored;
      });
      const readBacks = spyOn(store, 'download').mockImplementationOnce(async (...args) => {
        await replaceTheSource(change);
        return realDownload(...args);
      });

      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

      expect(readBacks).toHaveBeenCalledTimes(1);
      expect(uploadedKey).not.toBe('');
      await expect(
        realDownload({ providerType: 'fake', externalId: uploadedKey })
      ).rejects.toThrow();
      expect(await sourceRef()).toEqual(sourceAfter(status, key));
    }
  );

  test('storage whose settings change while the photo downloads is not written to', async () => {
    const source = bucket(leaving);
    const realDownload = source.download.bind(source);
    spyOn(source, 'download').mockImplementation(async (...args) => {
      await moveTheBucket();
      return realDownload(...args);
    });
    const uploads = spyOn(bucket(receiving), 'upload');

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

    expect(uploads).not.toHaveBeenCalled();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  test('the last checks before the upload and before the read-back each read the request, the car owner and the storage in one statement', async () => {
    const sent = () => currentTrace()?.sent.length ?? -1;
    const source = bucket(leaving);
    const realDownload = source.download.bind(source);
    let afterDownload = -1;
    spyOn(source, 'download').mockImplementation(async (...args) => {
      const bytes = await realDownload(...args);
      afterDownload = sent();
      return bytes;
    });
    const store = bucket(receiving);
    const realUpload = store.upload.bind(store);
    const realReadBack = store.download.bind(store);
    let beforeUpload = -1;
    let afterUpload = -1;
    let beforeReadBack = -1;
    spyOn(store, 'upload').mockImplementation(async (params: UploadParams) => {
      beforeUpload = sent();
      const stored = await realUpload(params);
      afterUpload = sent();
      return stored;
    });
    spyOn(store, 'download').mockImplementation(async (...args) => {
      beforeReadBack = sent();
      return realReadBack(...args);
    });

    const { result, live } = await traceStatements(() =>
      copyLeaverPhotos(leaveRequest(), inGrace())
    );

    expect(result).toBe(1);
    expect(afterDownload).toBeGreaterThan(0);
    for (const lastCheck of [
      live.sent.slice(afterDownload, beforeUpload),
      live.sent.slice(afterUpload, beforeReadBack),
    ]) {
      expect(lastCheck).toHaveLength(1);
      expect(lastCheck[0]).toContain('"users"');
      expect(lastCheck[0]).toContain('"photo_refs"');
      expect(lastCheck[0]).toContain('"user_providers"');
    }
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
  });

  test('a cancelled request starts no further upload or download', async () => {
    await photoOnTheCar('copy-photo-2', 'copy-photo-2-ref', leaving);
    const source = bucket(leaving);
    const realDownload = source.download.bind(source);
    const downloads = spyOn(source, 'download').mockImplementation(async (...args) => {
      await ctx.sql.run(
        'UPDATE users SET deletion_requested_at = NULL, deletion_due_at = NULL WHERE id = ?',
        [ctx.user.id]
      );
      return realDownload(...args);
    });
    const uploads = spyOn(bucket(receiving), 'upload');

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

    expect(downloads).toHaveBeenCalledTimes(1);
    expect(uploads).not.toHaveBeenCalled();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
    expect(await refsOf('copy-photo-2')).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  const cancelTheRequest = () =>
    ctx.sql.run(
      'UPDATE users SET deletion_requested_at = NULL, deletion_due_at = NULL WHERE id = ?',
      [ctx.user.id]
    );

  function openingFails(providerId: string, onOpen: () => Promise<unknown> = async () => {}) {
    createInstance.mockImplementation(async (row: { id: string; userId: string }) => {
      opened.push([row.id, row.userId]);
      if (row.id === providerId) {
        await onOpen();
        throw new Error('unreadable credentials');
      }
      return bucket(row.id);
    });
  }

  test('a request cancelled while its storage opens starts no download or upload for the rest of the batch', async () => {
    await photoOnTheCar('copy-photo-2', 'copy-photo-2-ref', leaving);
    createInstance.mockImplementation(async (row: { id: string; userId: string }) => {
      if (row.id === leaving) await cancelTheRequest();
      return bucket(row.id);
    });
    const downloads = spyOn(bucket(leaving), 'download');
    const uploads = spyOn(bucket(receiving), 'upload');

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

    expect(downloads).not.toHaveBeenCalled();
    expect(uploads).not.toHaveBeenCalled();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
    expect(await refsOf('copy-photo-2')).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  test('a request cancelled after a refused upload starts no upload at the next storage and no later download', async () => {
    await photoOnTheCar('copy-photo-2', 'copy-photo-2-ref', leaving);
    const spare = `${receiving}-spare`;
    await addStorage(member.id, spare);
    spyOn(bucket(receiving), 'upload').mockImplementation(async () => {
      await cancelTheRequest();
      throw new Error('quota exceeded');
    });
    const spareUploads = spyOn(bucket(spare), 'upload');
    const downloads = spyOn(bucket(leaving), 'download');

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

    expect(spareUploads).not.toHaveBeenCalled();
    expect(downloads).toHaveBeenCalledTimes(1);
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
    expect(await refsOf('copy-photo-2')).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  test('a car that changes hands while the recipient storage is prepared gets no upload, even to storage that cannot delete', async () => {
    const next = await createInvitee(ctx, 'copy-next');
    const registry = getStorageProviderRegistry();
    const realResolve = registry.resolveProviderFolderPath.bind(registry);
    const resolving = spyOn(registry, 'resolveProviderFolderPath').mockImplementation(
      async (...args) => {
        await moveTheCarTo(next.id);
        return realResolve(...args);
      }
    );
    const store = bucket(receiving);
    const uploads = spyOn(store, 'upload');
    spyOn(store, 'delete').mockResolvedValue(undefined);

    try {
      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);
      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);
    } finally {
      resolving.mockRestore();
    }

    expect(uploads).not.toHaveBeenCalled();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  test('a fallback storage that cannot be opened does not keep the copy from a healthy default', async () => {
    const spare = `${receiving}-broken-spare`;
    await addStorage(member.id, spare);
    openingFails(spare);

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(1);

    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
  });

  test('a default storage that is turned off leaves the copy to a healthy spare, which the recipient then reads', async () => {
    const spare = `${receiving}-spare`;
    await addStorage(member.id, spare);
    await ctx.sql.run("UPDATE user_providers SET status = 'disabled' WHERE id = ?", [receiving]);

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(1);

    expect(await refsOf(PHOTO)).toEqual([{ provider_id: spare, status: 'active' }]);
    expect((await purgeDueDeletions(atDeadline())).purged).toBe(1);
    const res = await thumbnail();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BYTES);
  });

  test('a default storage that throws while opening gets no copy anywhere, and the purge waits', async () => {
    const spare = `${receiving}-spare`;
    await addStorage(member.id, spare);
    openingFails(receiving);
    const spareUploads = spyOn(bucket(spare), 'upload');
    const downloads = spyOn(bucket(leaving), 'download');

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);
    expect((await purgeDueDeletions(atDeadline())).photos_elsewhere).toBe(1);

    expect(spareUploads).not.toHaveBeenCalled();
    expect(downloads).not.toHaveBeenCalled();
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
    expect(await droppedAudits()).toEqual([]);
  });

  test('storage that needs signing in again by the time the upload starts is not written to', async () => {
    const source = bucket(leaving);
    const realDownload = source.download.bind(source);
    spyOn(source, 'download').mockImplementation(async (...args) => {
      await ctx.sql.run("UPDATE user_providers SET status = 'needs_reauth' WHERE id = ?", [
        receiving,
      ]);
      return realDownload(...args);
    });
    const uploads = spyOn(bucket(receiving), 'upload');

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

    expect(uploads).not.toHaveBeenCalled();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  test.each([
    ['needs signing in again', 'needs_reauth'],
    ['is in error', 'error'],
  ])(
    'storage that %s during the read-back does not take the ref, the upload is removed and no other storage is tried',
    async (_, status) => {
      const spare = `${receiving}-spare`;
      await addStorage(member.id, spare);
      const store = bucket(receiving);
      const realUpload = store.upload.bind(store);
      const realDownload = store.download.bind(store);
      let uploadedKey = '';
      spyOn(store, 'upload').mockImplementation(async (params: UploadParams) => {
        const stored = await realUpload(params);
        uploadedKey = stored.externalId;
        return stored;
      });
      const readBacks = spyOn(store, 'download').mockImplementationOnce(async (...args) => {
        await ctx.sql.run('UPDATE user_providers SET status = ? WHERE id = ?', [status, receiving]);
        return realDownload(...args);
      });
      const spareUploads = spyOn(bucket(spare), 'upload');

      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

      expect(readBacks).toHaveBeenCalledTimes(1);
      expect(uploadedKey).not.toBe('');
      await expect(
        realDownload({ providerType: 'fake', externalId: uploadedKey })
      ).rejects.toThrow();
      expect(spareUploads).not.toHaveBeenCalled();
      expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
    }
  );

  test('a repoint that fails after a successful upload removes that upload and tries no other storage', async () => {
    const spare = `${receiving}-spare`;
    await addStorage(member.id, spare);
    const store = bucket(receiving);
    const realUpload = store.upload.bind(store);
    let uploadedKey = '';
    spyOn(store, 'upload').mockImplementation(async (params: UploadParams) => {
      const stored = await realUpload(params);
      uploadedKey = stored.externalId;
      return stored;
    });
    const spareUploads = spyOn(bucket(spare), 'upload');
    const failingLocks = spyOn(rowLocks, 'lockAll').mockRejectedValue(
      new Error('could not serialize access')
    );

    try {
      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);
    } finally {
      failingLocks.mockRestore();
    }

    expect(uploadedKey).not.toBe('');
    await expect(
      store.download({ providerType: 'fake', externalId: uploadedKey })
    ).rejects.toThrow();
    expect(spareUploads).not.toHaveBeenCalled();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  test('a checkpoint that fails after a successful upload removes that upload, and the ref stays', async () => {
    const store = bucket(receiving);
    const realUpload = store.upload.bind(store);
    const db = appContext().asyncDb;
    let uploadedKey = '';
    let failingSelect: ReturnType<typeof spyOn> | undefined;
    let selectFailed = false;
    spyOn(store, 'upload').mockImplementation(async (params: UploadParams) => {
      const stored = await realUpload(params);
      uploadedKey = stored.externalId;
      failingSelect = spyOn(db, 'select').mockImplementationOnce(() => {
        selectFailed = true;
        throw new Error('Connection terminated');
      });
      return stored;
    });
    const readBacks = spyOn(store, 'download');

    try {
      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);
    } finally {
      failingSelect?.mockRestore();
    }

    expect(selectFailed).toBe(true);
    expect(uploadedKey).not.toBe('');
    expect(readBacks).not.toHaveBeenCalled();
    readBacks.mockRestore();
    await expect(
      store.download({ providerType: 'fake', externalId: uploadedKey })
    ).rejects.toThrow();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  function uploadsTracked(store: FakeStorageProvider): () => string {
    const realUpload = store.upload.bind(store);
    let uploadedKey = '';
    spyOn(store, 'upload').mockImplementation(async (params: UploadParams) => {
      const stored = await realUpload(params);
      uploadedKey = stored.externalId;
      return stored;
    });
    return () => uploadedKey;
  }

  type Transaction = ReturnType<typeof appContext>['asyncDb']['transaction'];

  function repointLostAfterItSettles(commits: boolean) {
    const db = appContext().asyncDb;
    const realTransaction = db.transaction.bind(db);
    return spyOn(db, 'transaction').mockImplementationOnce((async (
      run: Parameters<Transaction>[0],
      config?: Parameters<Transaction>[1]
    ) => {
      await realTransaction(async (tx) => {
        await run(tx);
        if (!commits) throw new Error('Connection terminated');
      }, config);
      throw new Error('Connection terminated');
    }) as Transaction);
  }

  function repointLostWhileStillOpen(commits: boolean) {
    const db = appContext().asyncDb;
    const realTransaction = db.transaction.bind(db);
    let settled: Promise<unknown> = Promise.resolve();
    const spy = spyOn(db, 'transaction').mockImplementationOnce((async (
      run: Parameters<Transaction>[0],
      config?: Parameters<Transaction>[1]
    ) => {
      let wrote: () => void = () => undefined;
      const written = new Promise<void>((resolve) => {
        wrote = resolve;
      });
      settled = realTransaction(async (tx) => {
        const outcome = await run(tx);
        wrote();
        await Bun.sleep(150);
        if (!commits) throw new Error('Connection terminated');
        return outcome;
      }, config).catch(() => undefined);
      await written;
      throw new Error('Connection terminated');
    }) as Transaction);
    return { spy, settled: () => settled };
  }

  test('a repoint whose commit is not confirmed keeps its upload, which the recipient then reads after the purge', async () => {
    const store = bucket(receiving);
    const deletes = spyOn(store, 'delete');
    const lostAck = repointLostAfterItSettles(true);

    try {
      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);
    } finally {
      lostAck.mockRestore();
    }

    expect(deletes).not.toHaveBeenCalled();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
    expect((await purgeDueDeletions(atDeadline())).purged).toBe(1);
    const res = await thumbnail();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BYTES);
  });

  test('a repoint whose acknowledgement is lost while its commit is still in flight waits for it, keeps its upload, and the recipient reads it after the purge', async () => {
    const store = bucket(receiving);
    const uploadedKey = uploadsTracked(store);
    const deletes = spyOn(store, 'delete');
    const lostAck = repointLostWhileStillOpen(true);

    try {
      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);
    } finally {
      lostAck.spy.mockRestore();
      await lostAck.settled();
    }

    expect(uploadedKey()).not.toBe('');
    expect(deletes).not.toHaveBeenCalled();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
    expect((await purgeDueDeletions(atDeadline())).purged).toBe(1);
    const res = await thumbnail();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BYTES);
  });

  test('a repoint whose acknowledgement is lost while its transaction is still open waits for its rollback, then removes its upload, and the ref stays', async () => {
    const store = bucket(receiving);
    const uploadedKey = uploadsTracked(store);
    const lostAck = repointLostWhileStillOpen(false);

    try {
      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);
    } finally {
      lostAck.spy.mockRestore();
      await lostAck.settled();
    }

    expect(uploadedKey()).not.toBe('');
    await expect(
      store.download({ providerType: 'fake', externalId: uploadedKey() })
    ).rejects.toThrow();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  test('a repoint whose acknowledgement is lost and whose transaction rolled back removes its upload, and the ref stays', async () => {
    const store = bucket(receiving);
    const uploadedKey = uploadsTracked(store);
    const lostAck = repointLostAfterItSettles(false);

    try {
      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);
    } finally {
      lostAck.mockRestore();
    }

    expect(uploadedKey()).not.toBe('');
    await expect(
      store.download({ providerType: 'fake', externalId: uploadedKey() })
    ).rejects.toThrow();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  test('a repoint whose acknowledgement is lost and whose ref cannot be read again keeps its upload', async () => {
    const store = bucket(receiving);
    const uploadedKey = uploadsTracked(store);
    const deletes = spyOn(store, 'delete');
    let reReadFailed = false;
    const lostAck = repointLostAfterItSettles(true).mockImplementationOnce((async () => {
      reReadFailed = true;
      throw new Error('canceling statement due to statement timeout');
    }) as Transaction);

    try {
      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);
    } finally {
      lostAck.mockRestore();
    }

    expect(reReadFailed).toBe(true);
    expect(deletes).not.toHaveBeenCalled();
    expect(uploadedKey()).not.toBe('');
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
    const res = await thumbnail();
    expect(await res.text()).toBe(BYTES);
  });

  test('an active recipient ref with no key is not taken as the copy, so the purge copies the photo and the recipient reads it', async () => {
    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('copy-keyless', ?, ?, '', 'active')",
      [PHOTO, receiving]
    );
    const uploads = spyOn(bucket(receiving), 'upload');

    expect((await purgeDueDeletions(atDeadline())).purged).toBe(1);

    expect(uploads).toHaveBeenCalledTimes(1);
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
    expect(await droppedAudits()).toEqual([]);
    const res = await thumbnail();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BYTES);
  });

  test('a request cancelled during a successful upload reads nothing back, removes the upload and starts no later download', async () => {
    await photoOnTheCar('copy-photo-2', 'copy-photo-2-ref', leaving);
    const store = bucket(receiving);
    const realUpload = store.upload.bind(store);
    let uploadedKey = '';
    const uploads = spyOn(store, 'upload').mockImplementation(async (params: UploadParams) => {
      const stored = await realUpload(params);
      uploadedKey = stored.externalId;
      await cancelTheRequest();
      return stored;
    });
    const readBacks = spyOn(store, 'download');
    const sourceDownloads = spyOn(bucket(leaving), 'download');

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

    expect(uploadedKey).not.toBe('');
    expect(readBacks).not.toHaveBeenCalled();
    await expect(
      store.download({ providerType: 'fake', externalId: uploadedKey })
    ).rejects.toThrow();
    expect(uploads).toHaveBeenCalledTimes(1);
    expect(sourceDownloads).toHaveBeenCalledTimes(1);
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
    expect(await refsOf('copy-photo-2')).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  test.each([
    ['cannot be read back', () => Promise.reject(new Error('AccessDenied'))],
    ['reads back different bytes', () => Promise.resolve(Buffer.from('other-bytes'))],
  ])(
    'a copy that %s through the recipient storage is removed, the ref stays and no other storage is tried',
    async (_, readBack) => {
      const spare = `${receiving}-spare`;
      await addStorage(member.id, spare);
      const store = bucket(receiving);
      const realUpload = store.upload.bind(store);
      let uploadedKey = '';
      spyOn(store, 'upload').mockImplementation(async (params: UploadParams) => {
        const stored = await realUpload(params);
        uploadedKey = stored.externalId;
        return stored;
      });
      spyOn(store, 'download').mockImplementation(readBack);
      const deletes = spyOn(store, 'delete');
      const spareUploads = spyOn(bucket(spare), 'upload');

      expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);

      expect(uploadedKey).not.toBe('');
      expect(deletes).toHaveBeenCalledWith({ providerType: store.type, externalId: uploadedKey });
      expect(spareUploads).not.toHaveBeenCalled();
      expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
      expect((await purgeDueDeletions(atDeadline())).photos_elsewhere).toBe(1);
    }
  );

  test('storage that needs signing in again or is in error is never written to, and the purge waits', async () => {
    const spare = `${receiving}-spare`;
    await addStorage(member.id, spare);
    await ctx.sql.run("UPDATE user_providers SET status = 'needs_reauth' WHERE id = ?", [
      receiving,
    ]);
    await ctx.sql.run("UPDATE user_providers SET status = 'error' WHERE id = ?", [spare]);
    const uploads = [spyOn(bucket(receiving), 'upload'), spyOn(bucket(spare), 'upload')];

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(0);
    expect((await purgeDueDeletions(atDeadline())).photos_elsewhere).toBe(1);

    for (const upload of uploads) expect(upload).not.toHaveBeenCalled();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
    expect(await droppedAudits()).toEqual([]);
  });

  test('a run forgets where a cancelled request had got to', async () => {
    const revoked = `${leaving}-revoked`;
    await addStorage(ctx.user.id, revoked);
    await photoOnTheCar('copy-photo-2', 'a-revoked-ref', revoked);
    const failing = spyOn(bucket(revoked), 'download').mockRejectedValue(new Error('revoked'));
    expect(await copyLeaverPhotos(leaveRequest(), inGrace(), 1)).toBe(0);

    await cancelTheRequest();
    await copyPhotosForPendingDeletions(inGrace());
    await scheduleLeave(ctx.user.id);

    expect(await copyLeaverPhotos(leaveRequest(), inGrace(), 1)).toBe(0);
    expect(failing).toHaveBeenCalledTimes(2);
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);
  });

  test('a recipient whose default storage refuses the file gets the copy in their other storage', async () => {
    const spare = `${receiving}-spare`;
    await addStorage(member.id, spare);
    spyOn(bucket(receiving), 'upload').mockRejectedValue(new Error('quota exceeded'));

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(1);

    expect(await refsOf(PHOTO)).toEqual([{ provider_id: spare, status: 'active' }]);
    expect((await purgeDueDeletions(atDeadline())).purged).toBe(1);
  });

  test('a photo held in two leaving storages is uploaded to the recipient once', async () => {
    const backup = `${leaving}-backup`;
    await addStorage(ctx.user.id, backup);
    await photoOnTheCar(PHOTO, 'copy-photo-ref-backup', backup);
    const uploads = spyOn(bucket(receiving), 'upload');

    expect(await copyLeaverPhotos(leaveRequest(), inGrace())).toBe(1);

    expect(uploads).toHaveBeenCalledTimes(1);
    expect(await refsOf(PHOTO)).toEqual(
      [
        { provider_id: backup, status: 'active' },
        { provider_id: receiving, status: 'active' },
      ].sort((a, b) => a.provider_id.localeCompare(b.provider_id))
    );
    expect((await purgeDueDeletions(atDeadline())).purged).toBe(1);
    expect(uploads).toHaveBeenCalledTimes(1);
  });

  test('refs after a full batch of failing ones get their attempt on the next run, and the failing ones stay retryable', async () => {
    const revoked = `${leaving}-revoked`;
    await addStorage(ctx.user.id, revoked);
    await photoOnTheCar('copy-photo-2', 'a-revoked-ref', revoked);
    const failing = spyOn(bucket(revoked), 'download').mockRejectedValue(new Error('revoked'));

    expect(await copyLeaverPhotos(leaveRequest(), inGrace(), 1)).toBe(0);
    expect(await copyLeaverPhotos(leaveRequest(), inGrace(), 1)).toBe(1);
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
    expect(failing).toHaveBeenCalledTimes(1);

    expect(await copyLeaverPhotos(leaveRequest(), inGrace(), 1)).toBe(0);
    expect(failing).toHaveBeenCalledTimes(2);
    expect(await refsOf('copy-photo-2')).toEqual([{ provider_id: revoked, status: 'active' }]);
  });

  test('on the scheduled purge path, a ref behind a full batch of failing ones is copied within two runs', async () => {
    const revoked = `${leaving}-revoked`;
    await addStorage(ctx.user.id, revoked);
    for (let i = 0; i < PHOTO_COPY_BATCH; i++) {
      const n = String(i).padStart(3, '0');
      await photoOnTheCar(`copy-failing-${n}`, `a-revoked-ref-${n}`, revoked);
    }
    const failing = spyOn(bucket(revoked), 'download').mockRejectedValue(new Error('revoked'));
    dueSecond = Math.floor(Date.now() / 1000) - 60;
    await scheduleLeave(ctx.user.id);

    await purgeExpiredSessions();
    expect(failing).toHaveBeenCalledTimes(PHOTO_COPY_BATCH);
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: leaving, status: 'active' }]);

    await purgeExpiredSessions();
    expect(await refsOf(PHOTO)).toEqual([{ provider_id: receiving, status: 'active' }]);
    expect(failing).toHaveBeenCalledTimes(PHOTO_COPY_BATCH);
    expect(await stillThere(ctx.user.id)).toBe(true);
  });

  test("an active copy in recipient storage that needs signing in again doesn't count, so the purge waits", async () => {
    await ctx.sql.run("UPDATE user_providers SET status = 'needs_reauth' WHERE id = ?", [
      receiving,
    ]);
    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('copy-stale', ?, ?, 'VROOM/stale.jpg', 'active')",
      [PHOTO, receiving]
    );
    const uploads = spyOn(bucket(receiving), 'upload');

    const tally = await purgeDueDeletions(atDeadline());

    expect(tally.photos_elsewhere).toBe(1);
    expect(uploads).not.toHaveBeenCalled();
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(await refsOf(PHOTO)).toEqual([
      { provider_id: leaving, status: 'active' },
      { provider_id: receiving, status: 'active' },
    ]);
    expect(await droppedAudits()).toEqual([]);
  });
});

describe('photos whose recipient has no storage to copy into', () => {
  const STORAGE = 'nostore-leaving';

  async function recipientWithPhotos(
    prefix: string,
    photoCount: number,
    mimeType = 'image/jpeg'
  ): Promise<string> {
    const recipient = await createInvitee(ctx, prefix);
    const car = `${prefix}-car`;
    await seedCar(ctx, car, recipient.id);
    for (let i = 0; i < photoCount; i++) {
      const photo = `${prefix}-photo-${i}`;
      await ctx.sql.run(
        "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, 'vehicle', ?, ?, ?, 3)",
        [photo, recipient.id, car, FILE_NAME, mimeType]
      );
      await ctx.sql.run(
        "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES (?, ?, ?, ?, 'active')",
        [`${photo}-ref`, photo, STORAGE, `VROOM/${FILE_NAME}`]
      );
    }
    return recipient.id;
  }

  async function storageOf(
    userId: string,
    id: string,
    status: string,
    providerType = 's3'
  ): Promise<void> {
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status) VALUES (?, ?, 'storage', ?, 'Bucket', '', ?)",
      [id, userId, providerType, status]
    );
  }

  beforeEach(async () => {
    await storageOf(ctx.user.id, STORAGE, 'active');
    await scheduleLeave(ctx.user.id);
  });

  test('their refs go with the leaving storage, one audit row per recipient counts them, and the purge completes', async () => {
    const first = await recipientWithPhotos('nostore-a', 2);
    const second = await recipientWithPhotos('nostore-b', 1);
    await storageOf(second, 'nostore-b-disabled', 'disabled');

    const tally = await purgeDueDeletions(atDeadline());

    expect(tally.purged).toBe(1);
    expect(await stillThere(ctx.user.id)).toBe(false);
    expect(await ctx.sql.all("SELECT id FROM photo_refs WHERE photo_id LIKE 'nostore-%'")).toEqual(
      []
    );
    expect(
      await ctx.sql.all("SELECT id FROM photos WHERE id LIKE 'nostore-%' ORDER BY id")
    ).toEqual([
      { id: 'nostore-a-photo-0' },
      { id: 'nostore-a-photo-1' },
      { id: 'nostore-b-photo-0' },
    ]);
    const audits = await droppedAudits();
    expect(audits).toEqual(
      [
        { target_id: first, actor_kind: 'system', actor_user_id: null, details: '{"count":2}' },
        { target_id: second, actor_kind: 'system', actor_user_id: null, details: '{"count":1}' },
      ].sort((a, b) => a.target_id.localeCompare(b.target_id))
    );
    expect(JSON.stringify(audits)).not.toContain(FILE_NAME);
    expect(JSON.stringify(audits)).not.toContain(ctx.user.id);
    expect(await deletedAudits(ctx.user.id)).toHaveLength(1);
  });

  test('an active ref with no key at the recipient side is counted in the drop audit row, not taken as a copy', async () => {
    const recipient = await recipientWithPhotos('keyless', 1);
    await storageOf(recipient, 'keyless-disabled', 'disabled');
    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('keyless-photo-0-own', 'keyless-photo-0', 'keyless-disabled', '', 'active')"
    );

    const tally = await purgeDueDeletions(atDeadline());

    expect(tally.purged).toBe(1);
    expect(await refsOf('keyless-photo-0')).toEqual([
      { provider_id: 'keyless-disabled', status: 'active' },
    ]);
    expect(await droppedAudits()).toEqual([
      { target_id: recipient, actor_kind: 'system', actor_user_id: null, details: '{"count":1}' },
    ]);
  });

  test.each([
    ['needs signing in again', 'needs_reauth', 's3', 'image/jpeg'],
    ['is in error', 'error', 's3', 'image/jpeg'],
    ['only takes photos, for a PDF', 'active', 'google-photos', 'application/pdf'],
  ])(
    'a recipient whose storage %s keeps the request blocked and nothing is dropped',
    async (_, status, providerType, mimeType) => {
      const recipient = await recipientWithPhotos('reauth', 1, mimeType);
      await storageOf(recipient, 'reauth-storage', status, providerType);

      const tally = await purgeDueDeletions(atDeadline());

      expect(tally.photos_elsewhere).toBe(1);
      expect(await stillThere(ctx.user.id)).toBe(true);
      expect(await refsOf('reauth-photo-0')).toEqual([{ provider_id: STORAGE, status: 'active' }]);
      expect(await droppedAudits()).toEqual([]);
    }
  );
});

describe('where the grace copy had got to for each leaving account', () => {
  const LEAVERS = 3;
  const leaverIds = Array.from({ length: LEAVERS }, (_, i) => `cursor-leaver-${i}`);
  const INSERT_ROWS = 200;

  async function forgetPlannerStatsLeftByEarlierFiles(): Promise<void> {
    if (ON_POSTGRES) return;
    const stats = await ctx.sql.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'"
    );
    if (stats === null) return;
    await ctx.sql.run('DELETE FROM sqlite_stat1');
    await ctx.sql.run('ANALYZE sqlite_master');
  }

  beforeEach(forgetPlannerStatsLeftByEarlierFiles);
  beforeEach(forgetResumePointsForTests);

  async function insertRows(table: string, columns: string[], rows: SqlParam[][]): Promise<void> {
    const marks = `(${columns.map(() => '?').join(', ')})`;
    for (const part of chunk(rows, INSERT_ROWS)) {
      await ctx.sql.run(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${part.map(() => marks).join(', ')}`,
        part.flat()
      );
    }
  }

  const keyOf = (id: string, n: number) => `VROOM/${id}-${n}.jpg`;

  async function leaversWithRefs(ids: string[], refsEach = 1): Promise<void> {
    await seedCar(ctx, 'cursor-car');
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status) VALUES ('cursor-receiving', ?, 'storage', 's3', 'Bucket', '', 'active')",
      [ctx.user.id]
    );
    await insertRows(
      'users',
      ['id', 'email', 'display_name', 'deletion_requested_at', 'deletion_due_at'],
      ids.map((id) => [id, `${id}@test.invalid`, 'Leaver', dueSecond - WEEK_SECONDS, dueSecond])
    );
    await insertRows(
      'user_providers',
      ['id', 'user_id', 'domain', 'provider_type', 'display_name', 'credentials', 'status'],
      ids.map((id) => [`${id}-storage`, id, 'storage', 's3', 'Bucket', '', 'active'])
    );
    const refs = ids.flatMap((id) => Array.from({ length: refsEach }, (_, n) => ({ id, n })));
    await insertRows(
      'photos',
      ['id', 'user_id', 'entity_type', 'entity_id', 'file_name', 'mime_type', 'file_size'],
      refs.map(({ id, n }) => [
        `${id}-photo-${n}`,
        ctx.user.id,
        'vehicle',
        'cursor-car',
        FILE_NAME,
        'image/jpeg',
        3,
      ])
    );
    await insertRows(
      'photo_refs',
      ['id', 'photo_id', 'provider_id', 'storage_ref', 'status'],
      refs.map(({ id, n }) => [
        `${id}-ref-${n}`,
        `${id}-photo-${n}`,
        `${id}-storage`,
        keyOf(id, n),
        'active',
      ])
    );
  }

  const setRequests = async (ids: string[], dueAt: number | null) => {
    for (const part of chunk(ids, INSERT_ROWS)) {
      await ctx.sql.run(
        `UPDATE users SET deletion_requested_at = ?, deletion_due_at = ? WHERE id IN (${part.map(() => '?').join(', ')})`,
        [dueAt === null ? null : dueAt - WEEK_SECONDS, dueAt, ...part]
      );
    }
  };

  async function cursorsThenCancel(ids: string[]): Promise<void> {
    await setRequests(ids, dueSecond);
    for (const id of ids) await copyLeaverPhotos({ id, dueAt: atDeadline() }, inGrace(), 1);
    await ctx.sql.run(
      `UPDATE users SET deletion_requested_at = NULL, deletion_due_at = NULL WHERE id LIKE 'cursor-leaver-%'`
    );
  }

  test('a run looks every resume point up in one statement that binds nothing per resume point', async () => {
    await leaversWithRefs(leaverIds);
    const opening = spyOn(getStorageProviderRegistry(), 'createProviderInstance');
    opening.mockRejectedValue(new Error('unreadable credentials'));
    try {
      await cursorsThenCancel(leaverIds.slice(0, 1));
      const one = await traceStatements(() => copyPhotosForPendingDeletions(inGrace()));
      await cursorsThenCancel(leaverIds);
      const all = await traceStatements(() => copyPhotosForPendingDeletions(inGrace()));

      expect(all.live.sent).toHaveLength(2);
      expect(all.live.sent).toEqual(one.live.sent);
    } finally {
      opening.mockRestore();
    }
  });

  test('with more resume points than one batch, a run forgets the cancelled ones and keeps the rest, in one statement that binds nothing', async () => {
    const many = Array.from(
      { length: SQLITE_BATCH_SIZE + 1 },
      (_, i) => `cursor-many-${String(i).padStart(3, '0')}`
    );
    const cancelled = many.filter((_, i) => i % 2 === 0);
    const sampled = [0, 1, SQLITE_BATCH_SIZE - 1, SQLITE_BATCH_SIZE].map((i) => many[i] as string);
    await leaversWithRefs(many, 2);
    const attempted: string[] = [];
    const opening = spyOn(getStorageProviderRegistry(), 'createProviderInstance');
    try {
      opening.mockRejectedValue(new Error('unreadable credentials'));
      for (const id of many) {
        const request = { id, dueAt: atDeadline() };
        if (sampled.includes(id)) await copyLeaverPhotos(request, inGrace(), 1);
        else rememberResumePointForTests(request, `${id}-ref-0`);
      }
      await setRequests(cancelled, null);

      const run = await traceStatements(() => copyPhotosForPendingDeletions(atDeadline()));

      expect(run.live.sent).toHaveLength(2);
      expect(run.live.sent[0]).not.toMatch(/\?|\$\d/);
      await setRequests(cancelled, dueSecond);
      const storage = new FakeStorageProvider();
      spyOn(storage, 'download').mockImplementation(async (ref) => {
        attempted.push(ref.externalId);
        throw new Error('revoked');
      });
      opening.mockResolvedValue(storage);
      for (const id of sampled) await copyLeaverPhotos({ id, dueAt: atDeadline() }, inGrace(), 1);
    } finally {
      opening.mockRestore();
    }

    expect(attempted).toEqual(sampled.map((id) => keyOf(id, cancelled.includes(id) ? 0 : 1)));
  });
});
