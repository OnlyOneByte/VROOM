import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { rawAll } from '../../../db/dialect';
import { shareNotifications } from '../../../db/schema';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar } from '../../../test-helpers/members';
import { SHARE_NOTIFICATIONS_LIMIT } from '../../shares/notifications';
import { copyPhotosForPendingDeletions } from '../deletion-photo-copy';
import { purgeDueDeletions } from '../deletion-purge';
import { storageNoticesInsert } from '../deletion-storage-notice';

const START = new Date('2026-01-01T12:00:00.000Z');
const DUE_SECOND = START.getTime() / 1000 + 7 * 24 * 60 * 60;
const LEAVING_STORAGE = 'notice-leaving-storage';
const LEAVING_BACKUP = 'notice-leaving-backup';
const DAY_MS = 86_400_000;
const FILE_NAME = 'secret-receipt-name.jpg';
const CONFIRM = { confirm: 'DELETE' };

interface Listed {
  id: string;
  kind: string;
  vehicleId: string | null;
  isRead: boolean;
  title: string;
  body: string;
  url: string | null;
  photoCount?: number;
  dueAt?: string;
}

interface StoredNotice {
  recipient_id: string;
  leaver_id: string;
  photo_count: number | string;
  due_at: number | string;
}

let ctx: TestApp;
let asLeaver: RequestFn;

async function requestDeletion(): Promise<void> {
  const res = await asLeaver('POST', '/api/v1/auth/deletion', CONFIRM);
  expect(res.status, await res.clone().text()).toBe(200);
}

async function signInAgain(): Promise<void> {
  asLeaver = (await requestAs(ctx, ctx.user.id)).request;
}

async function storage(userId: string, id: string, status: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status) VALUES (?, ?, 'storage', 's3', 'Bucket', '', ?)",
    [id, userId, status]
  );
}

async function refAt(photo: string, provider: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES (?, ?, ?, ?, 'active')",
    [`${photo}-${provider}-ref`, photo, provider, `VROOM/${FILE_NAME}`]
  );
}

async function photoAtLeavingStorage(photo: string, ownerId: string, car: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, 'vehicle', ?, ?, 'image/jpeg', 3)",
    [photo, ownerId, car, FILE_NAME]
  );
  await refAt(photo, LEAVING_STORAGE);
}

async function shareUpdates(
  recipientId: string,
  car: string,
  count: number,
  createdAt: Date,
  isRead: boolean
): Promise<void> {
  await appContext()
    .asyncDb.insert(shareNotifications)
    .values(
      Array.from({ length: count }, (_, i) => ({
        id: `${recipientId}-update-${i}`,
        userId: recipientId,
        vehicleId: car,
        kind: 'role_changed' as const,
        vehicleName: 'Camry',
        isRead,
        createdAt,
      }))
    );
}

async function recipientWithPhotos(prefix: string, photoCount: number): Promise<Invitee> {
  const recipient = await createInvitee(ctx, prefix);
  const car = `${prefix}-car`;
  await seedCar(ctx, car, recipient.id);
  for (let i = 0; i < photoCount; i++) {
    await photoAtLeavingStorage(`${prefix}-photo-${i}`, recipient.id, car);
  }
  return recipient;
}

const storedNotices = () =>
  ctx.sql.all<StoredNotice>(
    'SELECT recipient_id, leaver_id, photo_count, due_at FROM deletion_storage_notices ORDER BY recipient_id, due_at'
  );

async function listed(who: Invitee): Promise<Listed[]> {
  const res = await who.request('GET', '/api/v1/shares/notifications');
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Listed[]>>(res)).data;
}

async function storageNotices(who: Invitee): Promise<Listed[]> {
  return (await listed(who)).filter((n) => n.kind === 'storage_needed');
}

beforeEach(async () => {
  setSystemTime(START);
  ctx = await createTestApp();
  asLeaver = ctx.authed;
  await storage(ctx.user.id, LEAVING_STORAGE, 'active');
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  ctx.close();
});

describe('at the start of the grace period', () => {
  test('each recipient without storage gets one notice with the photo count, the purge date and the storage link, and no file names', async () => {
    const twoCars = await recipientWithPhotos('notice-a', 2);
    await seedCar(ctx, 'notice-a-second-car', twoCars.id);
    await photoAtLeavingStorage('notice-a-photo-extra', twoCars.id, 'notice-a-second-car');
    await ctx.sql.run("UPDATE users SET time_zone = 'Pacific/Auckland' WHERE id = ?", [twoCars.id]);
    const single = await recipientWithPhotos('notice-b', 1);

    await requestDeletion();

    const counts = (await storedNotices()).map((n) => [
      n.recipient_id,
      n.leaver_id,
      Number(n.photo_count),
      Number(n.due_at),
    ]);
    expect(counts).toEqual(
      [
        [twoCars.id, ctx.user.id, 3, DUE_SECOND],
        [single.id, ctx.user.id, 1, DUE_SECOND],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    );

    const [forTwoCars] = await storageNotices(twoCars);
    expect(forTwoCars).toMatchObject({
      kind: 'storage_needed',
      vehicleId: null,
      isRead: false,
      title: 'Connect photo storage',
      body: '3 photos handed over to you will be removed on Jan 9, 2026. Connect storage to keep them.',
      url: '/settings/storage',
      photoCount: 3,
      dueAt: new Date(DUE_SECOND * 1000).toISOString(),
    });
    expect(await storageNotices(single)).toEqual([
      expect.objectContaining({
        body: '1 photo handed over to you will be removed on Jan 8, 2026. Connect storage to keep them.',
        url: '/settings/storage',
      }),
    ]);
    const everything = JSON.stringify([await listed(twoCars), await listed(single)]);
    expect(everything).not.toContain(FILE_NAME);
    expect(everything).not.toContain(ctx.user.id);
  });

  test('a recipient with storage that is turned on gets no notice, one whose only storage is turned off does', async () => {
    const connected = await recipientWithPhotos('notice-connected', 1);
    await storage(connected.id, 'notice-connected-storage', 'active');
    const turnedOff = await recipientWithPhotos('notice-off', 1);
    await storage(turnedOff.id, 'notice-off-storage', 'disabled');

    await requestDeletion();

    expect((await storedNotices()).map((n) => n.recipient_id)).toEqual([turnedOff.id]);
    expect(await storageNotices(connected)).toEqual([]);
    expect(await storageNotices(turnedOff)).toHaveLength(1);
  });

  test('a photo kept on two of the leaver storages counts once', async () => {
    await storage(ctx.user.id, LEAVING_BACKUP, 'active');
    const recipient = await recipientWithPhotos('notice-backup', 1);
    await refAt('notice-backup-photo-0', LEAVING_BACKUP);

    await requestDeletion();

    expect((await storedNotices()).map((n) => Number(n.photo_count))).toEqual([1]);
    expect(await storageNotices(recipient)).toEqual([
      expect.objectContaining({ photoCount: 1, body: expect.stringMatching(/^1 photo handed/) }),
    ]);
  });

  test('a leaver with no photos on anyone else records sends no notice', async () => {
    await seedCar(ctx, 'notice-own-car');
    await photoAtLeavingStorage('notice-own-photo', ctx.user.id, 'notice-own-car');

    await requestDeletion();

    expect(await storedNotices()).toEqual([]);
  });
});

describe('the notice is sent once and goes when it no longer applies', () => {
  test('asking again and the daily grace copy add no second notice', async () => {
    const recipient = await recipientWithPhotos('notice-again', 2);
    await requestDeletion();
    const before = await storedNotices();

    await copyPhotosForPendingDeletions(new Date(START.getTime() + 3_600_000));
    await signInAgain();
    await requestDeletion();

    expect(await storedNotices()).toEqual(before);
    expect(await storageNotices(recipient)).toHaveLength(1);
  });

  test('running the notice write again for the same deadline adds no second row', async () => {
    await recipientWithPhotos('notice-rerun', 1);
    await requestDeletion();
    const before = await storedNotices();

    await rawAll(appContext().asyncDb, storageNoticesInsert(ctx.user.id, DUE_SECOND, new Date()));

    expect(await storedNotices()).toEqual(before);
  });

  test('connecting storage clears the notice', async () => {
    const recipient = await recipientWithPhotos('notice-connect', 1);
    await requestDeletion();
    expect(await storageNotices(recipient)).toHaveLength(1);

    await storage(recipient.id, 'notice-connect-storage', 'active');

    expect(await storageNotices(recipient)).toEqual([]);
  });

  test('cancelling the deletion clears the notice, and a later request sends one for the new date', async () => {
    const recipient = await recipientWithPhotos('notice-cancel', 1);
    await requestDeletion();
    await signInAgain();
    expect((await asLeaver('POST', '/api/v1/auth/deletion/cancel')).status).toBe(200);

    expect(await storageNotices(recipient)).toEqual([]);

    setSystemTime(new Date(START.getTime() + 86_400_000));
    await signInAgain();
    await requestDeletion();

    const notices = await storageNotices(recipient);
    expect(notices.map((n) => n.dueAt)).toEqual([
      new Date((DUE_SECOND + 86_400) * 1000).toISOString(),
    ]);
    expect(notices[0]?.body).toContain('Jan 9, 2026');
  });

  test('deleting the recipient account takes their notice', async () => {
    const recipient = await recipientWithPhotos('notice-gone', 1);
    await requestDeletion();
    expect(await storedNotices()).toHaveLength(1);

    await ctx.sql.run('DELETE FROM users WHERE id = ?', [recipient.id]);

    expect(await storedNotices()).toEqual([]);
  });

  test('the purge takes the notices with the account', async () => {
    const recipient = await recipientWithPhotos('notice-purge', 1);
    await requestDeletion();
    expect(await storedNotices()).toHaveLength(1);

    const tally = await purgeDueDeletions(new Date(DUE_SECOND * 1000));

    expect(tally.purged).toBe(1);
    expect(await storedNotices()).toEqual([]);
    expect(await storageNotices(recipient)).toEqual([]);
  });
});

describe('reading the notice', () => {
  test('it is listed with the sharing updates, newest first, and they keep their shape', async () => {
    const recipient = await recipientWithPhotos('notice-list', 1);
    await appContext()
      .asyncDb.insert(shareNotifications)
      .values({
        id: 'notice-list-older',
        userId: recipient.id,
        vehicleId: 'notice-list-car',
        kind: 'role_changed',
        vehicleName: 'Camry',
        createdAt: new Date(START.getTime() - 60_000),
      });
    await requestDeletion();

    const [notice, share] = await listed(recipient);

    expect(notice?.kind).toBe('storage_needed');
    expect(share).toEqual({
      id: 'notice-list-older',
      userId: recipient.id,
      vehicleId: 'notice-list-car',
      kind: 'role_changed',
      vehicleName: 'Camry',
      level: null,
      isRead: false,
      createdAt: new Date(START.getTime() - 60_000).toISOString(),
      title: 'Your access changed',
      body: 'You are now a member on Camry',
      url: '/vehicles/notice-list-car',
    } as unknown as Listed);
  });

  test('an unread notice stays in the list ahead of newer updates that fill it, read or not', async () => {
    const recipient = await recipientWithPhotos('notice-crowd', 1);
    const unreadToo = await recipientWithPhotos('notice-crowd-unread', 1);
    await requestDeletion();
    const later = new Date(START.getTime() + DAY_MS);
    await shareUpdates(recipient.id, 'notice-crowd-car', SHARE_NOTIFICATIONS_LIMIT, later, true);
    await shareUpdates(
      unreadToo.id,
      'notice-crowd-unread-car',
      SHARE_NOTIFICATIONS_LIMIT,
      later,
      false
    );
    setSystemTime(new Date(START.getTime() + 2 * DAY_MS));

    for (const who of [recipient, unreadToo]) {
      const list = await listed(who);
      expect(list).toHaveLength(SHARE_NOTIFICATIONS_LIMIT);
      expect(list[0]).toMatchObject({ kind: 'storage_needed', isRead: false });
      expect(list.slice(1).every((n) => n.kind === 'role_changed')).toBe(true);
    }

    const [notice] = await storageNotices(recipient);
    await recipient.request('PUT', `/api/v1/shares/notifications/${notice?.id}/read`);
    expect(await storageNotices(recipient)).toEqual([]);
  });

  test('it is marked read on its own, only by its recipient', async () => {
    const recipient = await recipientWithPhotos('notice-read', 1);
    const other = await recipientWithPhotos('notice-read-other', 1);
    await requestDeletion();
    const [notice] = await storageNotices(recipient);
    if (!notice) throw new Error('no notice');

    expect(
      (await other.request('PUT', `/api/v1/shares/notifications/${notice.id}/read`)).status
    ).toBe(404);
    expect((await storageNotices(recipient))[0]?.isRead).toBe(false);

    const one = await recipient.request('PUT', `/api/v1/shares/notifications/${notice.id}/read`);
    expect(one.status).toBe(200);
    expect((await storageNotices(recipient))[0]?.isRead).toBe(true);
  });

  test('mark all read leaves a notice that came after the list was fetched unread', async () => {
    const recipient = await recipientWithPhotos('notice-bulk', 1);
    await shareUpdates(
      recipient.id,
      'notice-bulk-car',
      2,
      new Date(START.getTime() - 60_000),
      false
    );
    const onScreen = await listed(recipient);
    expect(onScreen.map((n) => n.kind)).toEqual(['role_changed', 'role_changed']);

    await requestDeletion();
    const bulk = await recipient.request('PUT', '/api/v1/shares/notifications/read');
    expect(bulk.status).toBe(200);

    const after = await listed(recipient);
    expect(after.filter((n) => n.kind === 'role_changed').every((n) => n.isRead)).toBe(true);
    expect(after.filter((n) => n.kind === 'storage_needed')).toEqual([
      expect.objectContaining({ isRead: false }),
    ]);
  });
});
