import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { CONFIG } from '../../../config';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

const WEEK_SECONDS = 7 * 24 * 60 * 60;

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
const sharing = CONFIG.sharing as { openInvitesPerVehicle: number };
const openCapWas = sharing.openInvitesPerVehicle;
afterEach(() => {
  sharing.openInvitesPerVehicle = openCapWas;
  ctx.close();
});

interface ShareRowDb {
  id: string;
  vehicle_id: string;
  shared_with_id: string | null;
  invited_email: string | null;
  status: string;
  expires_at: number | string | null;
}

async function shareRows(): Promise<ShareRowDb[]> {
  return (await ctx.sql.all('SELECT * FROM vehicle_shares ORDER BY id')) as ShareRowDb[];
}

async function shareById(id: string): Promise<ShareRowDb | undefined> {
  return (await shareRows()).find((r) => r.id === id);
}

async function seedUser(id: string): Promise<string> {
  await ctx.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
    id,
    `${id}@test.invalid`,
    id,
  ]);
  return id;
}

async function seedShare(id: string, vehicleId: string, sharedWithId: string, status: string) {
  await ctx.sql.run(
    `INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'viewer', ?, ?, 0, 0)`,
    [id, vehicleId, ctx.user.id, sharedWithId, status, `${sharedWithId}@test.invalid`]
  );
}

async function withShareRows(zipBuffer: Buffer, rows: Record<string, string>[]): Promise<Buffer> {
  const ZipArchive = (await import('../../../test-helpers/zip-archive')).ZipArchive;
  const zip = new ZipArchive(zipBuffer);
  const csv = zip.getEntry('vehicle_shares.csv')?.getData().toString('utf-8');
  if (!csv) throw new Error('vehicle_shares.csv missing from the backup ZIP');
  const [header] = csv.split('\n');
  const columns = header.split(',').map((h) => h.replace(/^"|"$/g, ''));
  const lines = rows.map((values) =>
    columns.map((col) => `"${(values[col] ?? '').replace(/"/g, '""')}"`).join(',')
  );
  zip.updateFile('vehicle_shares.csv', Buffer.from(`${csv.trimEnd()}\n${lines.join('\n')}\n`));
  return zip.toBuffer();
}

function shareRow(id: string, vehicleId: string, values: Record<string, string>) {
  return {
    id,
    vehicleId,
    ownerId: ctx.user.id,
    level: 'viewer',
    status: 'pending',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...values,
  };
}

async function restore(zip: Buffer, mode: 'replace' | 'merge' = 'replace') {
  const { restoreService } = await import('../restore');
  const result = await restoreService.restoreFromBackup(ctx.user.id, zip, mode);
  expect(result.success, JSON.stringify(result)).toBe(true);
  return result;
}

async function backup(): Promise<Buffer> {
  const { backupService } = await import('../backup');
  return backupService.exportAsZip(ctx.user.id);
}

describe('restored share invites', () => {
  test('a restored pending invite gets a fresh invite period; an accepted share gets none', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Kia', model: 'Niro', year: 2022 });
    const sharee = await seedUser('kept-1');
    await seedShare('share-accepted', vehicleId, sharee, 'accepted');
    const zip = await withShareRows(await backup(), [
      shareRow('share-pending', vehicleId, {
        invitedEmail: 'later@test.invalid',
        expiresAt: new Date(0).toISOString(),
      }),
    ]);

    const before = Math.floor(Date.now() / 1000);
    await restore(zip);

    const pending = await shareById('share-pending');
    expect(Number(pending?.expires_at)).toBeGreaterThanOrEqual(before + WEEK_SECONDS);
    expect((await shareById('share-accepted'))?.expires_at).toBeNull();
  });

  test("a share with the owner's own email or an unusable email is not restored", async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Kia', model: 'Niro', year: 2022 });
    const zip = await withShareRows(await backup(), [
      shareRow('own-email', vehicleId, { invitedEmail: ctx.user.email.toUpperCase() }),
      shareRow('not-email', vehicleId, { invitedEmail: 'not an email' }),
      shareRow('good', vehicleId, { invitedEmail: 'friend@test.invalid' }),
    ]);

    await restore(zip);

    expect((await shareRows()).map((row) => row.id)).toEqual(['good']);
  });

  test('rows for the same person on one car restore as one share', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Kia', model: 'Niro', year: 2022 });
    const sharee = await seedUser('same-1');
    await seedShare('share-accepted', vehicleId, sharee, 'accepted');
    const zip = await withShareRows(await backup(), [
      shareRow('again-by-email', vehicleId, { invitedEmail: `${sharee}@test.invalid` }),
      shareRow('invite-a', vehicleId, { invitedEmail: 'twice@test.invalid' }),
      shareRow('invite-b', vehicleId, { invitedEmail: 'Twice@Test.invalid' }),
    ]);

    await restore(zip);

    const rows = await shareRows();
    expect(rows.map((row) => [row.id, row.status])).toEqual([
      ['invite-a', 'pending'],
      ['share-accepted', 'accepted'],
    ]);
  });

  test('a merge restore keeps live shares and adds the new invites', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Kia', model: 'Niro', year: 2022 });
    const sharee = await seedUser('merge-1');
    await seedShare('share-accepted', vehicleId, sharee, 'accepted');
    const zip = await withShareRows(await backup(), [
      shareRow('again-by-email', vehicleId, { invitedEmail: `${sharee}@test.invalid` }),
      shareRow('new-invite', vehicleId, { invitedEmail: 'merged@test.invalid' }),
    ]);

    await restore(zip, 'merge');

    const rows = await shareRows();
    expect(rows.map((row) => [row.id, row.status, row.invited_email])).toEqual([
      ['new-invite', 'pending', 'merged@test.invalid'],
      ['share-accepted', 'accepted', `${sharee}@test.invalid`],
    ]);
  });

  test("an accepted share keeps its email only when it is the account's own", async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Kia', model: 'Niro', year: 2022 });
    const sharee = await seedUser('own-1');
    const other = await seedUser('other-1');
    await seedShare('share-accepted', vehicleId, sharee, 'accepted');
    await ctx.sql.run('UPDATE vehicle_shares SET invited_email = ? WHERE id = ?', [
      `${other}@test.invalid`,
      'share-accepted',
    ]);

    await restore(await backup());

    expect(await shareById('share-accepted')).toMatchObject({
      shared_with_id: sharee,
      status: 'accepted',
      invited_email: null,
    });
  });

  test('a restore brings back no more open invitations per vehicle than the cap', async () => {
    sharing.openInvitesPerVehicle = 2;
    const vehicleId = await seedVehicle(ctx, { make: 'Kia', model: 'Niro', year: 2022 });
    const other = await seedVehicle(ctx, { make: 'Mazda', model: '3', year: 2021 });
    const sharee = await seedUser('capped-1');
    await seedShare('share-accepted', vehicleId, sharee, 'accepted');
    const zip = await withShareRows(await backup(), [
      shareRow('invite-1', vehicleId, { invitedEmail: 'one@test.invalid' }),
      shareRow('invite-2', vehicleId, { invitedEmail: 'two@test.invalid' }),
      shareRow('invite-3', vehicleId, { invitedEmail: 'three@test.invalid' }),
      shareRow('other-1', other, { invitedEmail: 'three@test.invalid' }),
    ]);

    await restore(zip);

    expect((await shareRows()).map((row) => row.id)).toEqual([
      'invite-1',
      'invite-2',
      'other-1',
      'share-accepted',
    ]);
  });

  test('a merge restore counts the open invitations already on the vehicle', async () => {
    sharing.openInvitesPerVehicle = 2;
    const vehicleId = await seedVehicle(ctx, { make: 'Kia', model: 'Niro', year: 2022 });
    await ctx.sql.run(
      `INSERT INTO vehicle_shares (id, vehicle_id, owner_id, level, status, invited_email, expires_at)
       VALUES ('live-invite', ?, ?, 'viewer', 'pending', 'live@test.invalid', ?)`,
      [vehicleId, ctx.user.id, Math.floor(Date.now() / 1000) + WEEK_SECONDS]
    );
    const zip = await withShareRows(await backup(), [
      shareRow('invite-1', vehicleId, { invitedEmail: 'one@test.invalid' }),
      shareRow('invite-2', vehicleId, { invitedEmail: 'two@test.invalid' }),
    ]);

    await restore(zip, 'merge');

    expect((await shareRows()).map((row) => row.id)).toEqual(['invite-1', 'live-invite']);
  });
});
