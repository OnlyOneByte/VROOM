import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AppDb } from '../../../db/handle';
import { type PhotoRef, photoRefs, photos, userProviders } from '../../../db/schema';
import { traceStatements } from '../../../db/statement-count';
import { ON_POSTGRES } from '../../../test-helpers/http-client';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { PhotoRefRepository } from '../photo-ref-repository';
import { DEV_PENDING_QUEUE_SHA, DevPendingQueue } from './reference/dev-pending-queue';

const BASE = Date.UTC(2024, 0, 1);
const at = (seconds: number) => new Date(BASE + seconds * 1000);

const OWNER_A = 'ppq-user-a';
const OWNER_B = 'ppq-user-b';
const PROV_A = 'ppq-prov-a';
const PROV_B = 'ppq-prov-b';
const PROV_A2 = 'ppq-prov-a2';

type Seed = Pick<PhotoRef, 'id' | 'photoId' | 'providerId' | 'status' | 'retryCount'> & {
  created: number;
  synced?: number;
};

const REFS: Seed[] = [
  {
    id: 'r-a-pending-1',
    photoId: 'p-1',
    providerId: PROV_A,
    status: 'pending',
    retryCount: 0,
    created: 10,
  },
  {
    id: 'r-a-pending-0',
    photoId: 'p-2',
    providerId: PROV_A,
    status: 'pending',
    retryCount: 0,
    created: 10,
  },
  {
    id: 'r-a-failed-2',
    photoId: 'p-3',
    providerId: PROV_A,
    status: 'failed',
    retryCount: 2,
    created: 20,
  },
  {
    id: 'r-a-failed-1',
    photoId: 'p-4',
    providerId: PROV_A,
    status: 'failed',
    retryCount: 1,
    created: 5,
  },
  {
    id: 'r-b-pending',
    photoId: 'p-5',
    providerId: PROV_B,
    status: 'pending',
    retryCount: 0,
    created: 30,
  },
  {
    id: 'r-b-failed-0',
    photoId: 'p-6',
    providerId: PROV_B,
    status: 'failed',
    retryCount: 0,
    created: 30,
  },
  {
    id: 'r-a-active',
    photoId: 'p-7',
    providerId: PROV_A,
    status: 'active',
    retryCount: 0,
    created: 1,
    synced: 2,
  },
  {
    id: 'r-a-pending-retry-3',
    photoId: 'p-8',
    providerId: PROV_A,
    status: 'pending',
    retryCount: 3,
    created: 3,
  },
  {
    id: 'r-a-failed-3-revived',
    photoId: 'p-9',
    providerId: PROV_A,
    status: 'failed',
    retryCount: 3,
    created: 40,
  },
  {
    id: 'r-b-failed-5-stale',
    photoId: 'p-10',
    providerId: PROV_B,
    status: 'failed',
    retryCount: 5,
    created: 900,
  },
  {
    id: 'r-b-failed-4-via-active',
    photoId: 'p-7',
    providerId: PROV_B,
    status: 'failed',
    retryCount: 4,
    created: 1000,
  },
  {
    id: 'r-a2-failed-3-stale',
    photoId: 'p-11',
    providerId: PROV_A2,
    status: 'failed',
    retryCount: 3,
    created: 900,
  },
];

const QUEUED_ORDER = [
  'r-a-failed-1',
  'r-b-failed-0',
  'r-a-pending-0',
  'r-b-pending',
  'r-a-pending-1',
  'r-a-failed-2',
];

let testDb: TestDatabase;

async function seed(db: AppDb): Promise<void> {
  for (const [id, email] of [
    [OWNER_A, 'a@test.invalid'],
    [OWNER_B, 'b@test.invalid'],
  ]) {
    await testDb.sql.run(`INSERT INTO users (id, email, display_name) VALUES (?, ?, 'x')`, [
      id,
      email,
    ]);
  }
  await db.insert(userProviders).values([
    {
      id: PROV_A,
      userId: OWNER_A,
      domain: 'storage',
      providerType: 'fake',
      displayName: 'a',
      credentials: 'x',
      updatedAt: at(1500),
    },
    {
      id: PROV_B,
      userId: OWNER_B,
      domain: 'storage',
      providerType: 'fake',
      displayName: 'b',
      credentials: 'x',
      updatedAt: at(800),
    },
    {
      id: PROV_A2,
      userId: OWNER_A,
      domain: 'storage',
      providerType: 'fake',
      displayName: 'a2',
      credentials: 'x',
      updatedAt: at(100),
    },
  ]);
  const photoIds = [...new Set(REFS.map((ref) => ref.photoId))];
  await db.insert(photos).values(
    photoIds.map((id) => ({
      id,
      userId: OWNER_A,
      entityType: 'vehicle',
      entityId: 'veh',
      fileName: `${id}.jpg`,
      mimeType: 'image/jpeg',
      fileSize: 1,
      createdAt: at(0),
    }))
  );
  await db.insert(photoRefs).values(
    REFS.map((ref) => ({
      id: ref.id,
      photoId: ref.photoId,
      providerId: ref.providerId,
      storageRef: '',
      status: ref.status,
      retryCount: ref.retryCount,
      createdAt: at(ref.created),
      syncedAt: ref.synced === undefined ? null : at(ref.synced),
    }))
  );
}

beforeEach(async () => {
  testDb = await openTestDatabase();
  await seed(testDb.asyncDb);
});

afterEach(() => {
  testDb.close();
});

describe('photo sync queue matches the dev query', () => {
  test('the reference is pinned to the base commit', () => {
    expect(DEV_PENDING_QUEUE_SHA).toMatch(/^[0-9a-f]{40}$/);
  });

  test.each([1, 2, 3, 6, 7, 8, 9, 50])(
    'limit %i returns the same rows in the same order',
    async (limit) => {
      const current = new PhotoRefRepository(testDb.asyncDb);
      const dev = new DevPendingQueue(testDb.asyncDb);
      for (let round = 0; round < 3; round++) {
        const [mine, theirs] = [
          await current.findPendingOrFailed(limit),
          await dev.findPendingOrFailed(limit),
        ];
        expect(mine).toEqual(theirs);
      }
    }
  );

  test('failed rows at the retry ceiling come back only when revived, as on dev', async () => {
    const current = new PhotoRefRepository(testDb.asyncDb);
    const dev = new DevPendingQueue(testDb.asyncDb);
    const first = (await current.findPendingOrFailed(50)).map((ref) => ref.id);
    expect(first).toEqual([...QUEUED_ORDER, 'r-a-failed-3-revived', 'r-b-failed-4-via-active']);
    expect((await dev.findPendingOrFailed(50)).map((ref) => ref.id)).toEqual(first);
    expect(first).not.toContain('r-a-pending-retry-3');
    expect(first).not.toContain('r-b-failed-5-stale');
    expect(first).not.toContain('r-a2-failed-3-stale');
  });
});

async function sentQueueSql(db: AppDb): Promise<string> {
  const { live } = await traceStatements(() => new PhotoRefRepository(db).findPendingOrFailed(1));
  const queue = live.sent.find((text) => text.includes('row_number()'));
  if (!queue) throw new Error('queue query was not sent');
  return queue;
}

describe('photo sync queue plan', () => {
  test.skipIf(ON_POSTGRES)('SQLite reads the queue through pr_pending_idx', async () => {
    const text = await sentQueueSql(testDb.asyncDb);
    const plan = await testDb.sql.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`);
    const details = plan.map((row) => row.detail);
    expect(details.some((detail) => detail.includes('USING INDEX pr_pending_idx'))).toBe(true);
    expect(details.some((detail) => /^SCAN photo_refs\b/.test(detail))).toBe(false);
  });

  test.skipIf(!ON_POSTGRES)(
    'a generic Postgres plan reads the queue through pr_pending_idx',
    async () => {
      const text = await sentQueueSql(testDb.asyncDb);
      expect(text.match(/\$\d+/g)).toEqual(['$1']);
      await testDb.sql.run(`PREPARE pending_queue(int) AS ${text}`);
      try {
        await testDb.sql.run('SET plan_cache_mode = force_generic_plan');
        await testDb.sql.run('SET enable_seqscan = off');
        const plan = await testDb.sql.all<{ 'QUERY PLAN': string }>(
          'EXPLAIN EXECUTE pending_queue(1)'
        );
        expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toContain(
          'Index Scan using pr_pending_idx on photo_refs'
        );
      } finally {
        await testDb.sql.run('RESET enable_seqscan');
        await testDb.sql.run('RESET plan_cache_mode');
        await testDb.sql.run('DEALLOCATE pending_queue');
      }
    }
  );
});
