import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { appContext } from '../../../app-context';
import type { AsyncPgDatabase } from '../../../db/async-postgres';
import type { SqliteAppDatabase } from '../../../db/async-sqlite';
import { users } from '../../../db/schema';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { DEMO_USER_ID } from '../demo-account';
import { storedSessionId } from '../session-id';
import { sessionWithGrants } from '../session-prefetch';
import { SessionStore, withPrefetchedSession } from '../session-store';
import { validateAndRefreshSession } from '../utils';
import {
  devLuciaFor,
  devSessionWithGrants,
  devValidateAndRefreshSession,
  devWithPrefetchedSession,
} from './reference/session-dev';
import {
  advancingClockAfterSelect,
  at,
  DEMO_LIFETIME,
  DEMO_TOKEN,
  DISABLED,
  EXPIRES,
  HALF_LIFE,
  inRequest,
  LIFETIME,
  MINUTE,
  NOW,
  OTHER_TOKEN,
  OWNER,
  OWNER_TOKEN,
  PENDING,
  SECOND,
  type SeedSession,
  seconds,
  seedSession,
  seedUsers,
  sessionRows,
  tokenOf,
} from './session-fixtures';

interface SessionPath {
  validate(token: string): Promise<unknown>;
  helper(token: string, c: Context): Promise<unknown>;
  prefetchedValidate(token: string, onEntry?: () => void): Promise<unknown>;
  prefetchedHelper(token: string, c: Context, onEntry?: () => void): Promise<unknown>;
  create(userId: string, details: object, sessionId?: string): Promise<{ id: string }>;
  invalidate(token: string): Promise<void>;
  purge(): Promise<void>;
}

function sessionDb(resolveLookupAt?: number) {
  const db = appContext().asyncDb;
  return resolveLookupAt === undefined ? db : advancingClockAfterSelect(db, resolveLookupAt);
}

function storePath(resolveLookupAt?: number): SessionPath {
  const store = new SessionStore(sessionDb(resolveLookupAt));
  return {
    validate: (token) => store.validate(token),
    helper: (token, c) => validateAndRefreshSession(token, store, c),
    prefetchedValidate: async (token, onEntry) => {
      const prefetched = await sessionWithGrants(appContext().asyncDb, token, 'mine');
      return withPrefetchedSession(prefetched, () => {
        onEntry?.();
        return store.validate(token);
      });
    },
    prefetchedHelper: async (token, c, onEntry) => {
      const prefetched = await sessionWithGrants(appContext().asyncDb, token, 'mine');
      return withPrefetchedSession(prefetched, () => {
        onEntry?.();
        return validateAndRefreshSession(token, store, c);
      });
    },
    create: (userId, details, sessionId) =>
      store.create(userId, details, sessionId ? { sessionId } : undefined),
    invalidate: (token) => store.invalidate(token),
    purge: () => store.deleteExpired(),
  };
}

function referencePath(resolveLookupAt?: number): SessionPath {
  const db = sessionDb(resolveLookupAt);
  const reference = devLuciaFor(
    db as unknown as SqliteAppDatabase | AsyncPgDatabase,
    ON_POSTGRES ? 'pg' : 'sqlite'
  );
  return {
    validate: (token) => reference.validateSession(token),
    helper: (token, c) => devValidateAndRefreshSession(token, reference, c),
    prefetchedValidate: async (token, onEntry) => {
      const prefetched = await devSessionWithGrants(appContext().asyncDb, token, 'mine');
      return devWithPrefetchedSession(prefetched, () => {
        onEntry?.();
        return reference.validateSession(token);
      });
    },
    prefetchedHelper: async (token, c, onEntry) => {
      const prefetched = await devSessionWithGrants(appContext().asyncDb, token, 'mine');
      return devWithPrefetchedSession(prefetched, () => {
        onEntry?.();
        return devValidateAndRefreshSession(token, reference, c);
      });
    },
    create: (userId, details, sessionId) =>
      reference.createSession(userId, details, sessionId ? { sessionId } : undefined),
    invalidate: (token) => reference.invalidateSession(token),
    purge: () => reference.deleteExpiredSessions(),
  };
}

interface Scenario {
  sessions?: SeedSession[];
  prepare?: () => Promise<void>;
  startAt?: number;
  resolveLookupAt?: number;
  run: (path: SessionPath, c: Context) => Promise<unknown>;
}

async function outcomeOf(scenario: Scenario, pathFor: (resolveLookupAt?: number) => SessionPath) {
  await seedUsers();
  for (const session of scenario.sessions ?? []) await seedSession(session);
  await scenario.prepare?.();
  at(scenario.startAt ?? NOW);
  const path = pathFor(scenario.resolveLookupAt);
  const settled = await inRequest(async (c) => {
    try {
      return { value: await scenario.run(path, c) };
    } catch (error) {
      return { error: (error as Error).message };
    }
  });
  return { ...settled, rows: await sessionRows() };
}

async function expectTwins(scenario: Scenario) {
  const store = await outcomeOf(scenario, storePath);
  const reference = await outcomeOf(scenario, referencePath);
  expect(reference).toStrictEqual(store);
  return store;
}

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
  setSystemTime(new Date(NOW));
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  ctx.close();
});

const owner = (extra: Partial<SeedSession> = {}): SeedSession => ({
  token: OWNER_TOKEN,
  userId: OWNER.id,
  ...extra,
});
const demo = (extra: Partial<SeedSession> = {}): SeedSession => ({
  token: DEMO_TOKEN,
  userId: DEMO_USER_ID,
  expiresAt: NOW + DEMO_LIFETIME,
  ...extra,
});
const UNREPRESENTABLE_EXPIRY = (8_640_000_000_000 + 1) * SECOND;
const removeOwner = async () => {
  await appContext().asyncDb.delete(users).where(eq(users.id, OWNER.id));
};

type ValidationCase = Omit<Scenario, 'run'> & { token?: string };

const validations: [string, ValidationCase][] = [
  ['just before the refresh window', { sessions: [owner()], startAt: EXPIRES - HALF_LIFE - 1 }],
  ['at the start of the refresh window', { sessions: [owner()], startAt: EXPIRES - HALF_LIFE }],
  [
    'in the refresh window, last seen long ago',
    { sessions: [owner({ lastSeenAt: seconds(NOW) - 600 })], startAt: EXPIRES - HALF_LIFE },
  ],
  ['1 ms before expiry', { sessions: [owner()], startAt: EXPIRES - 1 }],
  [
    'at expiry, beside another session',
    {
      sessions: [
        owner(),
        { token: OTHER_TOKEN, userId: OWNER.id, expiresAt: EXPIRES + 86_400_000 },
      ],
      startAt: EXPIRES,
    },
  ],
  [
    'an unknown token',
    { sessions: [{ token: OTHER_TOKEN, userId: OWNER.id }], token: OWNER_TOKEN },
  ],
  ['a session whose user is gone', { sessions: [owner()], prepare: removeOwner }],
  [
    'a stored expiry too large to be a date',
    { sessions: [owner({ expiresAt: UNREPRESENTABLE_EXPIRY })] },
  ],
  ['a pending user', { sessions: [owner({ userId: PENDING.id })] }],
  ['a disabled user', { sessions: [owner({ userId: DISABLED.id })] }],
  [
    'last seen just over five minutes ago',
    { sessions: [owner({ lastSeenAt: seconds(NOW) - 301 })] },
  ],
  ['last seen exactly five minutes ago', { sessions: [owner({ lastSeenAt: seconds(NOW) - 300 })] }],
  ['never seen before', { sessions: [owner({ lastSeenAt: null })] }],
  [
    'a demo session in the refresh window',
    { sessions: [demo({ lastSeenAt: seconds(NOW + 30 * MINUTE) })], startAt: NOW + 30 * MINUTE },
  ],
  [
    'a stale demo session',
    { sessions: [demo({ lastSeenAt: seconds(NOW) - 301 })], startAt: NOW + 30 * MINUTE },
  ],
  [
    'an expired demo token',
    { sessions: [demo({ expiresAt: EXPIRES })], startAt: NOW + DEMO_LIFETIME },
  ],
  [
    'a lookup that resolves after expiry',
    { sessions: [owner()], startAt: EXPIRES - 1, resolveLookupAt: EXPIRES + 1 },
  ],
  [
    'a lookup that resolves at the refresh window',
    {
      sessions: [owner()],
      startAt: EXPIRES - HALF_LIFE - 1,
      resolveLookupAt: EXPIRES - HALF_LIFE,
    },
  ],
  [
    'a demo lookup that resolves after the demo expiry',
    {
      sessions: [demo()],
      startAt: NOW + DEMO_LIFETIME - 1,
      resolveLookupAt: NOW + DEMO_LIFETIME + 1,
    },
  ],
];

const tokenIn = (scenario: ValidationCase) =>
  scenario.token ?? scenario.sessions?.[0]?.token ?? OWNER_TOKEN;

describe('raw validation: the session store and the pinned dev reference agree on this engine', () => {
  for (const [name, scenario] of validations) {
    test(name, async () => {
      const token = tokenIn(scenario);
      await expectTwins({ ...scenario, run: (path) => path.validate(token) });
    });
  }
});

describe('the refresh helper: the session store and the pinned dev reference agree on this engine', () => {
  for (const [name, scenario] of validations) {
    test(name, async () => {
      const token = tokenIn(scenario);
      await expectTwins({ ...scenario, run: (path, c) => path.helper(token, c) });
    });
  }
});

describe('the prefetched lookup: the session store and the pinned dev reference agree on this engine', () => {
  const window = { sessions: [owner()], startAt: EXPIRES - HALF_LIFE };

  test('raw validation over the prefetched row', async () => {
    await expectTwins({ ...window, run: (path) => path.prefetchedValidate(OWNER_TOKEN) });
  });

  test('the refresh helper over the prefetched row', async () => {
    await expectTwins({ ...window, run: (path, c) => path.prefetchedHelper(OWNER_TOKEN, c) });
  });

  test('a prefetched row with a stored expiry too large to be a date', async () => {
    const outcome = await expectTwins({
      sessions: [owner({ expiresAt: UNREPRESENTABLE_EXPIRY })],
      run: (path) => path.prefetchedValidate(OWNER_TOKEN),
    });
    expect(outcome).toMatchObject({ result: { value: { session: null, user: null } }, rows: [] });
  });

  const clockAfterTurns = (turns: number, ms: number) => () => {
    const advance = (left: number) => queueMicrotask(() => (left > 1 ? advance(left - 1) : at(ms)));
    advance(turns);
  };

  const handoffs: [string, Omit<Scenario, 'run'>, number, (value: unknown) => void][] = [
    [
      'expiry one turn after entry rejects the prefetched session and deletes it',
      { sessions: [owner()], startAt: EXPIRES - 1 },
      1,
      (outcome) => expect(outcome).toMatchObject({ rows: [] }),
    ],
    [
      'expiry two turns after entry still accepts the prefetched session',
      { sessions: [owner()], startAt: EXPIRES - 1 },
      2,
      (outcome) => expect(outcome).toMatchObject({ rows: [{ id: storedSessionId(OWNER_TOKEN) }] }),
    ],
  ];

  for (const [name, scenario, turns, pinned] of handoffs) {
    const clock = clockAfterTurns(turns, EXPIRES);
    test(`raw validation: ${name}`, async () => {
      const outcome = await expectTwins({
        ...scenario,
        run: (path) => path.prefetchedValidate(OWNER_TOKEN, clock),
      });
      pinned(outcome);
    });

    test(`the refresh helper: ${name}`, async () => {
      const outcome = await expectTwins({
        ...scenario,
        run: (path, c) => path.prefetchedHelper(OWNER_TOKEN, c, clock),
      });
      pinned(outcome);
    });
  }

  test('the refresh window opening one turn after entry renews the prefetched session', async () => {
    const outcome = await expectTwins({
      sessions: [owner()],
      startAt: EXPIRES - HALF_LIFE - 1,
      run: (path) => path.prefetchedValidate(OWNER_TOKEN, clockAfterTurns(1, EXPIRES - HALF_LIFE)),
    });
    expect(outcome).toMatchObject({ result: { value: { session: { fresh: true } } } });
  });

  test('the prefetch itself returns the same lookup, grants and preferences', async () => {
    await seedUsers();
    await seedSession(owner());
    const prefetched = await sessionWithGrants(appContext().asyncDb, OWNER_TOKEN, 'mine');
    const reference = await devSessionWithGrants(appContext().asyncDb, OWNER_TOKEN, 'mine');
    expect<unknown>(reference).toStrictEqual(prefetched);
    expect(prefetched.lookup[0]?.id).toBe(storedSessionId(OWNER_TOKEN));
  });
});

describe('creating sessions: the session store and the pinned dev reference agree on this engine', () => {
  const details = {
    createdAt: seconds(NOW),
    lastSeenAt: seconds(NOW),
    device: 'Safari on iPhone',
    network: '198.51.100.0/24',
    signInMethod: 'github',
  };

  test('with no details', async () => {
    await expectTwins({ run: (path) => path.create(OWNER.id, {}, OWNER_TOKEN) });
  });

  test('with full details', async () => {
    await expectTwins({
      startAt: NOW + 1234,
      run: (path) => path.create(OWNER.id, details, OWNER_TOKEN),
    });
  });

  test('a demo session id, kept as given with its expiry capped', async () => {
    await expectTwins({
      run: (path) => path.create(DEMO_USER_ID, { signInMethod: 'demo' }, DEMO_TOKEN),
    });
  });

  test('a write that fails raises the same error', async () => {
    const outcome = await expectTwins({
      sessions: [owner()],
      run: (path) => path.create(OWNER.id, {}, OWNER_TOKEN),
    });
    expect(outcome.result).toEqual({ error: 'Could not save the sign-in session' });
  });

  test('a generated token has the same format and is stored only as its h1 hash', async () => {
    for (const pathFor of [storePath, referencePath]) {
      await seedUsers();
      const { id } = await pathFor().create(OWNER.id, {});
      expect(id).toMatch(/^[a-z2-7]{40}$/);
      expect((await sessionRows()).map((stored) => stored.id)).toEqual([
        `h1:${new Bun.CryptoHasher('sha256').update(id).digest('hex')}`,
      ]);
    }
  });
});

describe('invalidating and purging: the session store and the pinned dev reference agree on this engine', () => {
  test('invalidating deletes exactly that session, and it then fails raw validation', async () => {
    await expectTwins({
      sessions: [owner(), { token: OTHER_TOKEN, userId: OWNER.id }],
      run: async (path) => {
        await path.invalidate(OWNER_TOKEN);
        return path.validate(OWNER_TOKEN);
      },
    });
  });

  test('purging deletes every session expiring at or before now, the boundary included', async () => {
    const outcome = await expectTwins({
      sessions: [
        { token: tokenOf('a'), userId: OWNER.id, expiresAt: NOW - SECOND },
        { token: tokenOf('b'), userId: OWNER.id, expiresAt: NOW },
        { token: tokenOf('c'), userId: OWNER.id, expiresAt: NOW + SECOND },
      ],
      startAt: NOW + 999,
      run: (path) => path.purge(),
    });
    expect(outcome.rows.map((stored) => stored.id)).toEqual([storedSessionId(tokenOf('c'))]);
  });
});

describe('cross-reads: each side reads the rows the other writes, on this engine', () => {
  const sides: [string, typeof storePath, typeof storePath][] = [
    ['the store', storePath, referencePath],
    ['the reference', referencePath, storePath],
  ];
  const details = {
    createdAt: seconds(NOW),
    lastSeenAt: seconds(NOW),
    device: 'Safari on iPhone',
    network: '198.51.100.0/24',
    signInMethod: 'github',
  };

  for (const [writer, write, read] of sides) {
    test(`a session ${writer} creates validates the same under the other`, async () => {
      await seedUsers();
      await write().create(OWNER.id, details, OWNER_TOKEN);
      at(NOW + MINUTE);
      const expected = (await write().validate(OWNER_TOKEN)) as { user: { id: string } | null };
      expect(expected.user?.id).toBe(OWNER.id);
      expect(await read().validate(OWNER_TOKEN)).toStrictEqual(expected);
    });

    test(`a demo session ${writer} creates validates the same under the other`, async () => {
      await seedUsers();
      await write().create(DEMO_USER_ID, { signInMethod: 'demo' }, DEMO_TOKEN);
      at(NOW + MINUTE);
      const expected = (await write().validate(DEMO_TOKEN)) as { user: { demo: boolean } | null };
      expect(expected.user?.demo).toBe(true);
      expect(await read().validate(DEMO_TOKEN)).toStrictEqual(expected);
    });

    test(`a session ${writer} renews validates under the other with the renewed expiry`, async () => {
      await seedUsers();
      await seedSession(owner());
      const renewedAt = at(EXPIRES - HALF_LIFE);
      const renewed = (await write().validate(OWNER_TOKEN)) as {
        session: { fresh: boolean; expiresAt: Date };
        user: unknown;
      };
      expect(renewed.session).toMatchObject({
        fresh: true,
        expiresAt: new Date(renewedAt + LIFETIME),
      });
      const rows = await sessionRows();
      at(renewedAt + MINUTE);
      expect(await read().validate(OWNER_TOKEN)).toStrictEqual({
        user: renewed.user,
        session: { ...renewed.session, fresh: false, lastSeenAt: seconds(renewedAt) },
      });
      expect(await sessionRows()).toStrictEqual(rows);
    });
  }
});
