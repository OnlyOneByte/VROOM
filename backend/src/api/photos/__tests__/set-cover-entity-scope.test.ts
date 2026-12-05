import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { NotFoundError } from '../../../errors';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { PhotoRepository } from '../photo-repository';

let testDb: TestDatabase;
let repo: PhotoRepository;

const USER = 'user-a';
const VEH_1 = 'veh-1';
const VEH_2 = 'veh-2';

async function seedPhoto(id: string, vehicleId: string, isCover: boolean): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size, is_cover, sort_order)
     VALUES (?, ?, 'vehicle', ?, ?, 'image/jpeg', 1024, ?, 0)`,
    [id, USER, vehicleId, `${id}.jpg`, isCover ? 1 : 0]
  );
}

async function coverFlag(id: string): Promise<number> {
  return (
    (await testDb.sql.get('SELECT is_cover FROM photos WHERE id = ?', [id])) as { is_cover: number }
  ).is_cover;
}

beforeEach(async () => {
  testDb = await openTestDatabase();
  repo = new PhotoRepository(testDb.asyncDb);
  await testDb.sql.run(
    `INSERT INTO users (id, email, display_name) VALUES ('${USER}', 'a@test.invalid', 'A')`
  );
  await testDb.sql.run(
    `INSERT INTO vehicles (id, user_id, make, model, year) VALUES
      ('${VEH_1}', '${USER}', 'Toyota', 'Camry', 2022),
      ('${VEH_2}', '${USER}', 'Mazda', 'CX5', 2023)`
  );
});

afterEach(() => testDb.close());

describe('PhotoRepository.setCoverPhoto', () => {
  test('flips the target to cover and clears the previous cover within the entity', async () => {
    await seedPhoto('p1', VEH_1, true);
    await seedPhoto('p2', VEH_1, false);

    const result = await repo.setCoverPhoto('vehicle', VEH_1, 'p2');

    expect(result.id).toBe('p2');
    expect(result.isCover).toBe(true);
    expect(await coverFlag('p2')).toBe(1);
    expect(await coverFlag('p1')).toBe(0);
  });

  test('a photoId from another entity throws and leaves both covers unchanged', async () => {
    await seedPhoto('p1', VEH_1, true);
    await seedPhoto('p-other', VEH_2, false);

    await expect(repo.setCoverPhoto('vehicle', VEH_1, 'p-other')).rejects.toBeInstanceOf(
      NotFoundError
    );

    expect(await coverFlag('p1')).toBe(1);
    expect(await coverFlag('p-other')).toBe(0);
  });

  test('an unknown photoId throws NotFoundError and leaves the existing cover intact', async () => {
    await seedPhoto('p1', VEH_1, true);

    await expect(repo.setCoverPhoto('vehicle', VEH_1, 'nope')).rejects.toBeInstanceOf(
      NotFoundError
    );

    expect(await coverFlag('p1')).toBe(1);
  });
});
