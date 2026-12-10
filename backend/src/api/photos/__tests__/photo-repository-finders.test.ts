import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { PhotoRepository } from '../photo-repository';

let testDb: TestDatabase;
let repo: PhotoRepository;

const USER_A = 'user-a';
const VEH_A1 = 'veh-a1';

let counter = 0;

beforeEach(async () => {
  testDb = await openTestDatabase();
  repo = new PhotoRepository(testDb.asyncDb);
  await testDb.sql.run(
    `INSERT INTO users (id, email, display_name) VALUES ('${USER_A}', 'a@test.invalid', 'A')`
  );
  await testDb.sql.run(
    `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('${VEH_A1}', '${USER_A}', 'Toyota', 'Camry', 2022)`
  );
  counter = 0;
});

afterEach(() => {
  testDb.close();
});

function addPhoto(userId: string, entityType: string, entityId: string) {
  return repo.create({
    userId,
    entityType,
    entityId,
    fileName: `p-${++counter}.jpg`,
    mimeType: 'image/jpeg',
    fileSize: 1024,
    isCover: false,
  });
}

describe('PhotoRepository.findById', () => {
  test('returns the row for an existing id', async () => {
    const p = await addPhoto(USER_A, 'vehicle', VEH_A1);
    const found = await repo.findById(p.id);
    expect(found?.id).toBe(p.id);
    expect(found?.userId).toBe(USER_A);
  });

  test('returns null for a non-existent id (no throw)', async () => {
    expect(await repo.findById('does-not-exist')).toBeNull();
  });
});
