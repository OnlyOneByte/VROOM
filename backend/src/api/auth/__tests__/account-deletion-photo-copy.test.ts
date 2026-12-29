import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { FakeStorageProvider } from '../../providers/domains/storage/fake-provider';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import type { UploadParams } from '../../providers/domains/storage/storage-provider';
import { copyLeaverPhotos, copyPhotosForPendingDeletions } from '../deletion-photo-copy';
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
  ctx.sql.all<{ id: string; provider_id: string; status: string }>(
    'SELECT id, provider_id, status FROM photo_refs WHERE photo_id = ? ORDER BY id',
    [photoId]
  );

describe('photos on a car handed over before the account leaves', () => {
  const buckets = new Map<string, FakeStorageProvider>();
  const opened: [string, string][] = [];
  let createInstance: ReturnType<typeof spyOn>;
  let member: Invitee;
  let leaving: string;
  let receiving: string;

  async function connectStorage(userId: string, providerId: string): Promise<void> {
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

    expect(await refsOf(PHOTO)).toEqual([{ id: REF, provider_id: receiving, status: 'active' }]);
    expect(
      (await bucket(leaving).download({ providerType: 'fake', externalId: leavingKey })).toString()
    ).toBe(BYTES);

    const tally = await purgeDueDeletions(atDeadline());
    expect(tally.purged).toBe(1);
    expect(await stillThere(ctx.user.id)).toBe(false);
    const res = await thumbnail();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BYTES);
    expect(await refsOf(PHOTO)).toEqual([{ id: REF, provider_id: receiving, status: 'active' }]);
    expect(await droppedAudits()).toEqual([]);
  });

  test('the daily cleanup job runs the grace copy for an account still inside its grace period', async () => {
    await purgeExpiredSessions();

    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(await refsOf(PHOTO)).toEqual([{ id: REF, provider_id: receiving, status: 'active' }]);
  });

  test('a copy left for the purge gets its attempt there, and the account goes', async () => {
    expect((await purgeDueDeletions(atDeadline())).purged).toBe(1);

    expect(await refsOf(PHOTO)).toEqual([{ id: REF, provider_id: receiving, status: 'active' }]);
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
    expect(await refsOf(PHOTO)).toEqual([{ id: REF, provider_id: receiving, status: 'active' }]);
  });

  test('re-running the copy makes no provider call and changes no row', async () => {
    await copyPhotosForPendingDeletions(inGrace());
    const refs = await ctx.sql.all('SELECT * FROM photo_refs ORDER BY id');
    const calls = createInstance.mock.calls.length;
    const uploads = spyOn(bucket(receiving), 'upload');
    const downloads = spyOn(bucket(leaving), 'download');

    expect(await copyPhotosForPendingDeletions(inGrace())).toBe(0);
    expect(await copyLeaverPhotos(ctx.user.id, inGrace())).toBe(0);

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

    expect(await copyLeaverPhotos(ctx.user.id, inGrace())).toBe(1);

    expect(await refsOf(PHOTO)).toEqual([{ id: REF, provider_id: receiving, status: 'active' }]);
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

    expect(await copyLeaverPhotos(ctx.user.id, inGrace())).toBe(0);

    expect(uploadedKey).not.toBe('');
    await expect(
      store.download({ providerType: 'fake', externalId: uploadedKey })
    ).rejects.toThrow();
    expect(await refsOf(PHOTO)).toEqual([
      { id: REF, provider_id: leaving, status: 'active' },
      { id: 'copy-won', provider_id: receiving, status: 'active' },
    ]);
  });
});

describe('photos whose recipient has no storage to copy into', () => {
  const STORAGE = 'nostore-leaving';

  async function recipientWithPhotos(prefix: string, photoCount: number): Promise<string> {
    const recipient = await createInvitee(ctx, prefix);
    const car = `${prefix}-car`;
    await seedCar(ctx, car, recipient.id);
    for (let i = 0; i < photoCount; i++) {
      const photo = `${prefix}-photo-${i}`;
      await ctx.sql.run(
        "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, 'vehicle', ?, ?, 'image/jpeg', 3)",
        [photo, recipient.id, car, FILE_NAME]
      );
      await ctx.sql.run(
        "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES (?, ?, ?, ?, 'active')",
        [`${photo}-ref`, photo, STORAGE, `VROOM/${FILE_NAME}`]
      );
    }
    return recipient.id;
  }

  async function storageOf(userId: string, id: string, status: string): Promise<void> {
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status) VALUES (?, ?, 'storage', 's3', 'Bucket', '', ?)",
      [id, userId, status]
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

  test('a recipient whose storage needs signing in again keeps the request blocked and nothing is dropped', async () => {
    const recipient = await recipientWithPhotos('reauth', 1);
    await storageOf(recipient, 'reauth-storage', 'needs_reauth');

    const tally = await purgeDueDeletions(atDeadline());

    expect(tally.photos_elsewhere).toBe(1);
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(await refsOf('reauth-photo-0')).toEqual([
      { id: 'reauth-photo-0-ref', provider_id: STORAGE, status: 'active' },
    ]);
    expect(await droppedAudits()).toEqual([]);
  });
});
