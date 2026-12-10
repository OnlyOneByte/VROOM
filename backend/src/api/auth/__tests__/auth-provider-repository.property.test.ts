import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { AuthProviderRepository, buildAuthProviderConfig } from '../auth-provider-repository';

let testDb: TestDatabase;
let repo: AuthProviderRepository;

const USER_ID = 'test-user-1';
const USER_ID_2 = 'test-user-2';

async function seedTestData(): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO users (id, email, display_name) VALUES ('${USER_ID}', 'user1@test.invalid', 'User One')`
  );
  await testDb.sql.run(
    `INSERT INTO users (id, email, display_name) VALUES ('${USER_ID_2}', 'user2@test.invalid', 'User Two')`
  );
}

beforeEach(async () => {
  testDb = await openTestDatabase();
  repo = new AuthProviderRepository(testDb.asyncDb);
  await seedTestData();
});

afterEach(() => {
  testDb.close();
});

const providerTypeArb = fc.constantFrom('google', 'github');

const providerAccountIdArb = fc.stringMatching(/^[a-z0-9]{5,20}$/);

const emailArb = fc
  .tuple(fc.stringMatching(/^[a-z0-9]{3,10}$/), fc.constantFrom('gmail.invalid', 'example.com'))
  .map(([local, domain]) => `${local}@${domain}`);

const displayNameArb = fc.stringMatching(/^[A-Za-z ]{3,20}$/);

const avatarUrlArb = fc.oneof(
  fc.constant(undefined),
  fc.stringMatching(/^https:\/\/[a-z]{3,10}\.com\/[a-z]{3,10}$/)
);

describe('findByProviderIdentity', () => {
  test('returns the created auth row when queried by identity tuple', async () => {
    await fc.assert(
      fc.asyncProperty(
        providerTypeArb,
        providerAccountIdArb,
        emailArb,
        displayNameArb,
        async (providerType, providerAccountId, email, displayName) => {
          const created = await repo.create({
            userId: USER_ID,
            authProvider: providerType,
            providerAccountId,
            email,
            displayName,
          });

          const found = await repo.findByProviderIdentity(providerType, providerAccountId);
          expect(found).not.toBeNull();
          expect(found?.id).toBe(created.id);
          expect(found?.userId).toBe(USER_ID);
          expect(found?.domain).toBe('auth');
          expect(found?.providerType).toBe(providerType);
          expect(found?.providerAccountId).toBe(providerAccountId);

          await repo.delete(created.id, USER_ID);
        }
      ),
      { numRuns: 50 }
    );
  });

  test('returns null for non-existent identity', async () => {
    const result = await repo.findByProviderIdentity('google', 'nonexistent-id');
    expect(result).toBeNull();
  });
});

describe('findByUserId', () => {
  test('returns all auth rows for a user ordered by createdAt asc', async () => {
    const row1 = await repo.create({
      userId: USER_ID,
      authProvider: 'google',
      providerAccountId: 'goog-aaa',
      email: 'a@test.invalid',
      displayName: 'A',
    });
    const row2 = await repo.create({
      userId: USER_ID,
      authProvider: 'github',
      providerAccountId: 'gh-bbb',
      email: 'b@test.invalid',
      displayName: 'B',
    });
    await testDb.sql.run('UPDATE user_providers SET created_at = created_at - 60 WHERE id = ?', [
      row1.id,
    ]);

    const rows = await repo.findByUserId(USER_ID);
    expect(rows.length).toBe(2);
    expect(rows[0].id).toBe(row1.id);
    expect(rows[1].id).toBe(row2.id);

    for (const row of rows) {
      expect(row.domain).toBe('auth');
    }
  });

  test('does not return other users auth rows', async () => {
    await repo.create({
      userId: USER_ID,
      authProvider: 'google',
      providerAccountId: 'goog-111',
      email: 'u1@test.invalid',
      displayName: 'U1',
    });
    await repo.create({
      userId: USER_ID_2,
      authProvider: 'google',
      providerAccountId: 'goog-222',
      email: 'u2@test.invalid',
      displayName: 'U2',
    });

    const rows = await repo.findByUserId(USER_ID);
    expect(rows.length).toBe(1);
    expect(rows[0].userId).toBe(USER_ID);
  });
});

describe('create', () => {
  test('inserts auth row with domain=auth, empty credentials, config with email', async () => {
    await fc.assert(
      fc.asyncProperty(
        providerTypeArb,
        providerAccountIdArb,
        emailArb,
        displayNameArb,
        avatarUrlArb,
        async (providerType, providerAccountId, email, displayName, avatarUrl) => {
          const created = await repo.create({
            userId: USER_ID,
            authProvider: providerType,
            providerAccountId,
            email,
            displayName,
            avatarUrl,
          });

          expect(created.domain).toBe('auth');
          expect(created.providerType).toBe(providerType);
          expect(created.providerAccountId).toBe(providerAccountId);
          expect(created.credentials).toBe('');
          expect(created.displayName).toBe(displayName);

          const config = created.config as Record<string, unknown>;
          expect(config.email).toBe(email);
          if (avatarUrl) {
            expect(config.avatarUrl).toBe(avatarUrl);
          }

          await repo.delete(created.id, USER_ID);
        }
      ),
      { numRuns: 50 }
    );
  });
});

describe('delete', () => {
  test('removes the specified auth row', async () => {
    const row = await repo.create({
      userId: USER_ID,
      authProvider: 'google',
      providerAccountId: 'del-test',
      email: 'del@test.invalid',
      displayName: 'Del',
    });

    await repo.delete(row.id, USER_ID);
    const found = await repo.findByProviderIdentity('google', 'del-test');
    expect(found).toBeNull();
  });

  test('does not delete rows belonging to other users', async () => {
    const row = await repo.create({
      userId: USER_ID_2,
      authProvider: 'google',
      providerAccountId: 'other-user-row',
      email: 'other@test.invalid',
      displayName: 'Other',
    });

    await repo.delete(row.id, USER_ID);
    const found = await repo.findByProviderIdentity('google', 'other-user-row');
    expect(found).not.toBeNull();
  });
});

describe('countByUserId', () => {
  test('counts only auth rows for the user', async () => {
    expect(await repo.countByUserId(USER_ID)).toBe(0);

    await repo.create({
      userId: USER_ID,
      authProvider: 'google',
      providerAccountId: 'cnt-1',
      email: 'cnt1@test.invalid',
      displayName: 'Cnt1',
    });
    expect(await repo.countByUserId(USER_ID)).toBe(1);

    await repo.create({
      userId: USER_ID,
      authProvider: 'github',
      providerAccountId: 'cnt-2',
      email: 'cnt2@test.invalid',
      displayName: 'Cnt2',
    });
    expect(await repo.countByUserId(USER_ID)).toBe(2);
  });

  test('does not count storage rows', async () => {
    await testDb.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
       VALUES ('storage-1', '${USER_ID}', 'storage', 'google-drive', 'My Drive', 'enc-creds', 'active')`
    );

    expect(await repo.countByUserId(USER_ID)).toBe(0);
  });
});

describe('updateProfile', () => {
  test('updates email, displayName, and avatarUrl in config', async () => {
    const row = await repo.create({
      userId: USER_ID,
      authProvider: 'google',
      providerAccountId: 'upd-test',
      email: 'old@test.invalid',
      displayName: 'Old Name',
    });

    await repo.updateProfile(row.id, USER_ID, {
      email: 'new@test.invalid',
      displayName: 'New Name',
      avatarUrl: 'https://example.com/avatar',
    });

    const updated = await repo.findByProviderIdentity('google', 'upd-test');
    expect(updated).not.toBeNull();
    expect(updated?.displayName).toBe('New Name');
    const config = updated?.config as Record<string, unknown>;
    expect(config.email).toBe('new@test.invalid');
    expect(config.avatarUrl).toBe('https://example.com/avatar');
  });

  test('does not update rows belonging to other users', async () => {
    const row = await repo.create({
      userId: USER_ID_2,
      authProvider: 'google',
      providerAccountId: 'other-user-profile',
      email: 'victim@test.invalid',
      displayName: 'Victim',
    });

    await repo.updateProfile(row.id, USER_ID, {
      email: 'attacker@test.invalid',
      displayName: 'Hijacked',
    });

    const found = await repo.findByProviderIdentity('google', 'other-user-profile');
    expect(found?.displayName).toBe('Victim');
    expect((found?.config as Record<string, unknown> | undefined)?.email).toBe(
      'victim@test.invalid'
    );
  });
});

describe('Domain isolation', () => {
  test('auth operations do not affect storage rows', async () => {
    await testDb.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
       VALUES ('storage-iso', '${USER_ID}', 'storage', 'google-drive', 'My Drive', 'enc-creds', 'active')`
    );

    const authRow = await repo.create({
      userId: USER_ID,
      authProvider: 'google',
      providerAccountId: 'iso-auth',
      email: 'iso@test.invalid',
      displayName: 'Iso',
    });

    const authRows = await repo.findByUserId(USER_ID);
    expect(authRows.every((r) => r.domain === 'auth')).toBe(true);
    expect(authRows.find((r) => r.id === 'storage-iso')).toBeUndefined();

    await repo.delete(authRow.id, USER_ID);

    const storageRow = (await testDb.sql.get(
      "SELECT * FROM user_providers WHERE id = 'storage-iso'"
    )) as Record<string, unknown> | null;
    expect(storageRow).not.toBeNull();
    expect(storageRow?.domain).toBe('storage');
  });

  test('findByProviderIdentity only searches auth domain', async () => {
    await testDb.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, provider_account_id, display_name, credentials, status)
       VALUES ('storage-with-paid', '${USER_ID}', 'storage', 'google', 'some-id', 'Storage Google', 'enc', 'active')`
    );

    const found = await repo.findByProviderIdentity('google', 'some-id');
    expect(found).toBeNull();
  });
});

describe('buildAuthProviderConfig', () => {
  test('builds the { email, avatarUrl } config shape', () => {
    expect(buildAuthProviderConfig('a@test.invalid', 'https://x/avatar.png')).toEqual({
      email: 'a@test.invalid',
      avatarUrl: 'https://x/avatar.png',
    });
  });

  test('avatarUrl is optional (undefined when omitted)', () => {
    expect(buildAuthProviderConfig('a@test.invalid')).toEqual({
      email: 'a@test.invalid',
      avatarUrl: undefined,
    });
  });
});
