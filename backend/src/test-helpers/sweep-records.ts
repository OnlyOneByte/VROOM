import { storedSessionId } from '../api/auth/session-id';
import { storePending } from '../utils/pending-credentials';
import type { TestApp } from './http-client';

const JUNE_2024 = 1_717_200_000;
const JUNE_2025 = 1_748_736_000;
const PHOTO_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

const photoStoreOf = (id: string) => `${id}-photos`;
const sweepPhotoIds = (id: string) => [id, `${id}-2`];
const sweepOrphanOf = (id: string) => `${id}-orphan`;
export const sweepSessionOf = (id: string) => `${id}-session`;
export const sweepTripCarOf = (id: string) => `${id}-trip`;

export async function storeSweepPhotos(ctx: TestApp, id: string): Promise<void> {
  const { getStorageProviderRegistry } = await import('../api/providers/domains/storage/registry');
  const store = await getStorageProviderRegistry().getProvider(photoStoreOf(id), ctx.user.id);
  for (const photoId of [...sweepPhotoIds(id), sweepOrphanOf(id)]) {
    await store.upload({
      fileName: `${photoId}.jpg`,
      buffer: PHOTO_BYTES,
      mimeType: 'image/jpeg',
      entityType: 'vehicle',
      entityId: id,
      pathHint: '',
      rawPath: 'sweep',
    });
  }
}

export async function seedSweepRecords(ctx: TestApp, id: string, inviterId: string): Promise<void> {
  const owner = ctx.user.id;
  const run = (sql: string, params: (string | number)[]) => ctx.sql.run(sql, params);

  await run(
    "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status) VALUES (?, ?, 'storage', 's3', 'Sweep bucket', '', ?, 'active')",
    [
      id,
      owner,
      JSON.stringify({ endpoint: 'https://s3.example.com', bucket: 'b', region: 'us-east-1' }),
    ]
  );
  for (const account of ['auth', 'auth-kept']) {
    await run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials) VALUES (?, ?, 'auth', 'github', 'Sweep sign-in', '')",
      [`${id}-${account}`, owner]
    );
  }
  await run('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', [
    storedSessionId(sweepSessionOf(id)),
    owner,
    JUNE_2025 * 2,
  ]);
  await run(
    "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status) VALUES (?, ?, 'storage', 'fake', 'Sweep photos', '', 'active')",
    [photoStoreOf(id), owner]
  );
  for (const photoId of sweepPhotoIds(id)) {
    await run(
      "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, 'vehicle', ?, 'car.jpg', 'image/jpeg', ?)",
      [photoId, owner, id, PHOTO_BYTES.length]
    );
    await run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES (?, ?, ?, ?, 'active')",
      [photoId, photoId, photoStoreOf(id), `sweep/${photoId}.jpg`]
    );
  }
  await run(
    "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, 'odometer_entry', ?, 'gone.jpg', 'image/jpeg', ?)",
    [sweepOrphanOf(id), owner, `${id}-gone`, PHOTO_BYTES.length]
  );
  await run(
    "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES (?, ?, ?, ?, 'active')",
    [sweepOrphanOf(id), sweepOrphanOf(id), photoStoreOf(id), `sweep/${sweepOrphanOf(id)}.jpg`]
  );
  await run(
    "INSERT INTO vehicle_drivers (id, vehicle_id, name, created_by) VALUES (?, ?, 'Sweep', ?)",
    [id, id, owner]
  );
  await run(
    "INSERT INTO driver_backfills (id, vehicle_id, mode, entries, created_by) VALUES (?, ?, 'logged', '[]', ?)",
    [id, id, owner]
  );
  await run(
    "INSERT INTO vehicle_financing (id, vehicle_id, financing_type, provider, original_amount, term_months, start_date, payment_amount, payment_frequency) VALUES (?, ?, 'loan', 'Sweep Bank', 1000, 12, ?, 100, 'monthly')",
    [id, id, JUNE_2024]
  );
  await run(
    "INSERT INTO expenses (id, vehicle_id, category, date, expense_amount, user_id, created_by) VALUES (?, ?, 'maintenance', ?, 40, ?, ?)",
    [id, id, JUNE_2024, owner, owner]
  );
  for (const part of ['a', 'b']) {
    await run(
      "INSERT INTO expenses (id, vehicle_id, category, date, expense_amount, user_id, created_by, group_id, group_total, split_method) VALUES (?, ?, 'maintenance', ?, 15, ?, ?, ?, 30, 'even')",
      [`${id}-split-${part}`, id, JUNE_2024, owner, owner, id]
    );
  }
  await run("INSERT INTO insurance_policies (id, user_id, company) VALUES (?, ?, 'Sweep Mutual')", [
    id,
    owner,
  ]);
  await run(
    'INSERT INTO insurance_terms (id, policy_id, start_date, end_date) VALUES (?, ?, ?, ?)',
    [id, id, JUNE_2024, JUNE_2025]
  );
  await run('INSERT INTO insurance_term_vehicles (term_id, vehicle_id) VALUES (?, ?)', [id, id]);
  await run(
    "INSERT INTO insurance_coverages (id, term_id, code, deductible, label, from_before) VALUES (?, ?, 'other', 50000, 'Deductible (from before)', true)",
    [`legacy-ded-${id}`, id]
  );
  await run(
    "INSERT INTO insurance_claims (id, policy_id, term_id, vehicle_id, claim_date, claim_type) VALUES (?, ?, ?, ?, ?, 'collision')",
    [id, id, id, id, JUNE_2024]
  );
  await run(
    'INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at, created_by) VALUES (?, ?, ?, 1000, ?, ?)',
    [id, id, owner, JUNE_2024, owner]
  );
  await run(
    "INSERT INTO reminders (id, user_id, name, type, frequency, start_date, created_by) VALUES (?, ?, 'Sweep', 'notification', 'monthly', ?, ?)",
    [id, owner, JUNE_2024, owner]
  );
  await run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [id, id]);
  await run(
    'INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date) VALUES (?, ?, ?, ?)',
    [id, id, owner, JUNE_2024]
  );
  await run(
    "INSERT INTO share_notifications (id, user_id, vehicle_id, kind, vehicle_name, created_at) VALUES (?, ?, ?, 'accepted', 'Sweep', ?)",
    [id, owner, id, JUNE_2024 * 1000]
  );
  await run(
    "INSERT INTO trips (id, vehicle_id, user_id, start_odometer, end_odometer, purpose, trip_date, created_by) VALUES (?, ?, ?, 1000, 1100, 'business', ?, ?)",
    [id, id, owner, JUNE_2024, owner]
  );
  await run(
    "INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, 'Mazda', '3', 2021)",
    [sweepTripCarOf(id), owner]
  );
  await run(
    'INSERT INTO user_preferences (user_id, location_enabled) VALUES (?, true) ON CONFLICT (user_id) DO UPDATE SET location_enabled = true',
    [owner]
  );
  for (const car of [id, sweepTripCarOf(id)]) {
    await run(
      "INSERT INTO trip_drafts (id, vehicle_id, user_id, start_odometer, purpose, started_at) VALUES (?, ?, ?, 2000, 'business', ?)",
      [car, car, owner, JUNE_2024]
    );
  }
  await run(
    "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, level, status, invited_email) VALUES (?, ?, ?, 'viewer', 'pending', 'sweep-invite@x.test')",
    [id, id, owner]
  );
  for (const invite of ['accept', 'decline']) {
    await run(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, 'Honda', 'Fit', 2019)",
      [`${id}-${invite}`, inviterId]
    );
    await run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES (?, ?, ?, ?, 'viewer', 'pending', 'sweep-owner@x.test')",
      [`${id}-${invite}`, `${id}-${invite}`, inviterId, owner]
    );
  }
  for (const [transfer, from, to] of [
    [`${id}-transfer`, owner, inviterId],
    [`${id}-offered`, inviterId, owner],
    [`${id}-handover`, inviterId, owner],
  ]) {
    await run(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, 'Honda', 'Jazz', 2018)",
      [transfer as string, from as string]
    );
    await run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) VALUES (?, ?, ?, ?, 'viewer', 'accepted')",
      [transfer as string, transfer as string, from as string, to as string]
    );
    await run(
      "INSERT INTO vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, expires_at) VALUES (?, ?, 'Sweep car', ?, ?, 4102444800)",
      [transfer as string, transfer as string, from as string, to as string]
    );
  }
  for (const [reminder, cars] of [
    [`${id}-handover-own`, [`${id}-handover`]],
    [`${id}-handover-shared`, [`${id}-handover`, `${id}-offered`]],
  ] as const) {
    await run(
      "INSERT INTO reminders (id, user_id, name, type, frequency, start_date) VALUES (?, ?, 'Sweep', 'notification', 'monthly', ?)",
      [reminder, inviterId, JUNE_2024]
    );
    for (const car of cars) {
      await run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
        reminder,
        car,
      ]);
    }
  }
  await run(
    "INSERT INTO roles (id, scope, name, built_in, owner_user_id) VALUES (?, 'vehicle', 'Sweep', FALSE, ?)",
    [id, owner]
  );
  storePending(owner, id, 'sweep-refresh-token', 'sweep@x.test', 'google-photos');
}
