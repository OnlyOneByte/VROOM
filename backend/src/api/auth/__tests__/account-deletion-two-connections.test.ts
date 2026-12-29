import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ReservedSQL } from 'bun';
import { eq, sql } from 'drizzle-orm';
import {
  type AppContext,
  appContext,
  createPostgresAppContext,
  installAppContext,
  repos,
} from '../../../app-context';
import { openAsyncPostgres } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { rawAll } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import * as rowLocks from '../../../db/row-locks';
import {
  rolePermissions,
  roles,
  serverSettings,
  userPreferences,
  userProviders,
  users,
  vehicleShares,
  vehicles,
  vehicleTransfers,
} from '../../../db/schema';
import {
  assignServerRole,
  ROLE_MANAGE_PERMISSION,
  syncBuiltInRoles,
} from '../../../permissions/grants';
import { FULL_ADMIN_PERMISSIONS } from '../../../permissions/server-admins';
import { FakeStorageProvider } from '../../providers/domains/storage/fake-provider';
import * as storageRegistry from '../../providers/domains/storage/registry';
import { scheduleDeletion } from '../deletion';
import {
  copyLeaverPhotos,
  type Repoint,
  type RepointOutcome,
  repointToRecipient,
} from '../deletion-photo-copy';
import { purgeAccount } from '../deletion-purge';
import { SESSION_COOKIE_NAME } from '../session-store';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const WAIT_LIMIT_MS = 10_000;

const placeholder = (part: string) => ['fake', part].join('-');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'account deletion from two backend connections on a real Postgres server',
  () => {
    const name = `vroom_deletion_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    let previous: AppContext | undefined;
    let watcher: ReservedSQL;
    let holder: ReservedSQL;
    let blocker: ReservedSQL;
    const spies: { mockRestore: () => void }[] = [];
    let serial = 0;

    async function reserve(): Promise<ReservedSQL> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      return reserved;
    }

    beforeAll(async () => {
      try {
        previous = appContext();
      } catch {
        previous = undefined;
      }
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 1).migrate();
      const connected = await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 4).connect();
      const pooled = openAsyncPostgres(Array.isArray(connected) ? connected : [connected]);
      installAppContext(createPostgresAppContext(pooled.db));
      const db = appContext().asyncDb;
      await syncBuiltInRoles(db);
      await db
        .insert(serverSettings)
        .values({ id: 1, signupMode: 'open', setupCompletedAt: new Date() })
        .onConflictDoNothing();
      watcher = await reserve();
      holder = await reserve();
      blocker = await reserve();
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (previous) installAppContext(previous);
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    beforeEach(async () => {
      await holder.unsafe('rollback').catch(() => undefined);
      await blocker.unsafe('rollback').catch(() => undefined);
    });

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    async function account(role: 'member' | 'admin'): Promise<string> {
      const id = `two-conn-deletion-${++serial}`;
      const db = appContext().asyncDb;
      await db.insert(users).values({ id, email: `${id}@vroom.test`, displayName: id });
      await assignServerRole(db, id, role);
      return id;
    }

    async function untilWaiting(): Promise<boolean> {
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        const rows = (await watcher.unsafe(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'"
        )) as { n: number }[];
        if ((rows[0]?.n ?? 0) >= 1) return true;
        await sleep(20);
      }
      return false;
    }

    async function signedIn(userId: string): Promise<string> {
      const sessionId = `${userId}-session`;
      await watcher.unsafe('insert into sessions (id, user_id, expires_at) values ($1, $2, $3)', [
        sessionId,
        userId,
        Math.floor(Date.now() / 1000) + 3600,
      ]);
      return sessionId;
    }

    async function dueAt(userId: string): Promise<unknown> {
      const rows = (await watcher.unsafe('select deletion_due_at from users where id = $1', [
        userId,
      ])) as { deletion_due_at: unknown }[];
      return rows[0]?.deletion_due_at ?? null;
    }

    async function twoAdmins(): Promise<{ leaving: string; staying: string; sessionId: string }> {
      await watcher.unsafe(
        "delete from role_assignments where scope_id is null and role_id = 'builtin_admin'"
      );
      const leaving = await account('admin');
      const staying = await account('admin');
      return { leaving, staying, sessionId: await signedIn(leaving) };
    }

    function requestLeave(leaving: string, sessionId: string): Promise<string> {
      return scheduleDeletion({ id: leaving, sessionId }).then(
        () => 'scheduled',
        (error: Error) => error.message
      );
    }

    const ROLE_LOCK = "select pg_advisory_xact_lock(hashtextextended('role-managers', 0))";
    const FULL_ADMIN_ONLY = FULL_ADMIN_PERMISSIONS.find(
      (p) => p !== ROLE_MANAGE_PERMISSION
    ) as string;

    async function holderOverride(userId: string, permission: string, effect: 'allow' | 'deny') {
      await holder.unsafe(
        "insert into permission_overrides (id, user_id, scope, scope_id, permission, effect) values ($1, $2, 'server', null, $3, $4)",
        [`${userId}-${effect}-${permission}`, userId, permission, effect]
      );
    }

    async function holderMakesAdmin(userId: string) {
      await holder.unsafe(
        "insert into role_assignments (id, user_id, role_id, scope_id) values ($1, $2, 'builtin_admin', null)",
        [`${userId}-made-admin`, userId]
      );
    }

    const LAST_ADMIN = 'Make someone else a full admin before this account is deleted';

    test(
      'a session a sign-in commits while the request waits is ended with the others',
      async () => {
        const userId = await account('member');
        const sessionId = await signedIn(userId);
        await holder.unsafe('begin');
        await holder.unsafe('select id from users where id = $1 for no key update', [userId]);
        await holder.unsafe('insert into sessions (id, user_id, expires_at) values ($1, $2, $3)', [
          `${userId}-late-session`,
          userId,
          Math.floor(Date.now() / 1000) + 3600,
        ]);
        const scheduled = scheduleDeletion({ id: userId, sessionId });
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect((await scheduled).dueAt).toBeGreaterThan(0);
        const left = (await watcher.unsafe('select id from sessions where user_id = $1', [
          userId,
        ])) as unknown[];
        expect(left).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an uncommitted turn-off of the other admin holds the request, which then refuses',
      async () => {
        const { leaving, staying, sessionId } = await twoAdmins();
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holder.unsafe('update users set disabled_at = $1 where id = $2', [
          Math.floor(Date.now() / 1000),
          staying,
        ]);
        const leave = requestLeave(leaving, sessionId);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await leave).toBe(LAST_ADMIN);
        expect(await dueAt(leaving)).toBeNull();
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an uncommitted demotion of the other admin holds the request, which then refuses',
      async () => {
        const { leaving, staying, sessionId } = await twoAdmins();
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holder.unsafe(
          "delete from role_assignments where user_id = $1 and scope_id is null and role_id = 'builtin_admin'",
          [staying]
        );
        const leave = requestLeave(leaving, sessionId);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await leave).toBe(LAST_ADMIN);
        expect(await dueAt(leaving)).toBeNull();
      },
      TEST_TIMEOUT_MS
    );

    test(
      'with the other admin left in place the held request goes through once the holder commits',
      async () => {
        const { leaving, sessionId } = await twoAdmins();
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        const leave = requestLeave(leaving, sessionId);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await leave).toBe('scheduled');
        expect(await dueAt(leaving)).not.toBeNull();
      },
      TEST_TIMEOUT_MS
    );

    async function adminAndMember(): Promise<{ admin: string; member: string; sessionId: string }> {
      await watcher.unsafe(
        "delete from role_assignments where scope_id is null and role_id = 'builtin_admin'"
      );
      const admin = await account('admin');
      const member = await account('member');
      return { admin, member, sessionId: await signedIn(member) };
    }

    test(
      'an uncommitted hand-over that makes a plain member the last full admin holds the request, which then refuses',
      async () => {
        const { admin, member, sessionId } = await adminAndMember();
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holderMakesAdmin(member);
        await holderOverride(admin, FULL_ADMIN_ONLY, 'deny');
        const leave = requestLeave(member, sessionId);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await leave).toBe(LAST_ADMIN);
        expect(await dueAt(member)).toBeNull();
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an uncommitted hand-over that makes a role-manage delegate the last full admin holds the request, which then refuses',
      async () => {
        const { admin, member, sessionId } = await adminAndMember();
        await watcher.unsafe(
          "insert into permission_overrides (id, user_id, scope, scope_id, permission, effect) values ($1, $2, 'server', null, $3, 'allow')",
          [`${member}-delegate`, member, ROLE_MANAGE_PERMISSION]
        );
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holderMakesAdmin(member);
        await holderOverride(admin, FULL_ADMIN_ONLY, 'deny');
        const leave = requestLeave(member, sessionId);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await leave).toBe(LAST_ADMIN);
        expect(await dueAt(member)).toBeNull();
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an uncommitted schedule by the other admin holds the request, which then refuses',
      async () => {
        const { leaving, staying, sessionId } = await twoAdmins();
        const now = Math.floor(Date.now() / 1000);
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holder.unsafe(
          'update users set deletion_requested_at = $1, deletion_due_at = $2 where id = $3',
          [now, now + 604_800, staying]
        );
        const leave = requestLeave(leaving, sessionId);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await leave).toBe(LAST_ADMIN);
        expect(await dueAt(leaving)).toBeNull();
      },
      TEST_TIMEOUT_MS
    );

    async function waitingOnLocks(count: number): Promise<boolean> {
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        const rows = (await watcher.unsafe(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'"
        )) as { n: number }[];
        if ((rows[0]?.n ?? 0) >= count) return true;
        await sleep(20);
      }
      return false;
    }

    async function dueNow(userId: string): Promise<void> {
      const now = Math.floor(Date.now() / 1000);
      await watcher.unsafe(
        'update users set deletion_requested_at = $1, deletion_due_at = $2 where id = $3',
        [now - 604_860, now - 60, userId]
      );
    }

    async function deletedAudits(userId: string): Promise<unknown[]> {
      return (await watcher.unsafe(
        "select id from audit_events where action = 'account.deleted' and target_id = $1",
        [userId]
      )) as unknown[];
    }

    async function linkGithub(userId: string): Promise<string> {
      const accountId = `${userId}-gh`;
      await appContext()
        .asyncDb.insert(userProviders)
        .values({
          id: `${userId}-link`,
          userId,
          domain: 'auth',
          providerType: 'github',
          providerAccountId: accountId,
          displayName: 'github',
          credentials: '',
        });
      return accountId;
    }

    async function seedCarOf(userId: string): Promise<string> {
      const car = `${userId}-car`;
      await appContext()
        .asyncDb.insert(vehicles)
        .values({ id: car, userId, make: 'VW', model: 'Up', year: 2020 });
      return car;
    }

    async function withPreferences(...userIds: string[]): Promise<void> {
      for (const userId of userIds) {
        await appContext().asyncDb.insert(userPreferences).values({ userId }).onConflictDoNothing();
      }
    }

    async function rowsOf(query: string, params: unknown[]): Promise<unknown[]> {
      return (await watcher.unsafe(query, params)) as unknown[];
    }

    const nowSecond = () => Math.floor(Date.now() / 1000);

    async function deadlocks(): Promise<number> {
      const rows = (await watcher.unsafe(
        'select deadlocks::int as n from pg_stat_database where datname = current_database()'
      )) as { n: number }[];
      return rows[0]?.n ?? -1;
    }

    async function githubSignIn(
      userId: string,
      accountId: string,
      whileProviderAnswers: () => Promise<void> = async () => undefined
    ): Promise<() => Promise<Response>> {
      const { app } = await import('../../../app');
      const { CONFIG } = await import('../../../config');
      const { githubAuthProvider, githubApp } = await import('../providers/github');
      const config = CONFIG as unknown as { disableRateLimit: boolean };
      const saved = { ...githubApp, disableRateLimit: config.disableRateLimit };
      config.disableRateLimit = true;
      githubApp.clientId = placeholder('id');
      githubApp.clientSecret = placeholder('app');
      spies.push(
        {
          mockRestore: () => {
            config.disableRateLimit = saved.disableRateLimit;
            githubApp.clientId = saved.clientId;
            githubApp.clientSecret = saved.clientSecret;
          },
        },
        spyOn(githubAuthProvider, 'validateAuthorizationCode').mockResolvedValue({
          accessToken: placeholder('access'),
        }),
        spyOn(githubAuthProvider, 'fetchUserInfo').mockImplementation(async () => {
          await whileProviderAnswers();
          return {
            providerAccountId: accountId,
            email: `${userId}@vroom.test`,
            displayName: userId,
          };
        })
      );
      const start = await app.request('/api/v1/auth/login/github');
      const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
      const cookie = start.headers.get('set-cookie')?.match(/oauth_login_state=[^;]*/)?.[0] ?? '';
      return async () =>
        app.request(`/api/v1/auth/callback/github?code=auth-code&state=${state}`, {
          headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' },
        });
    }

    function sessionCookieOf(res: Response): string | null {
      const name = SESSION_COOKIE_NAME;
      const match = (res.headers.get('set-cookie') ?? '').match(new RegExp(`${name}=([^;]+)`));
      return match?.[1] ?? null;
    }

    test(
      'a sign-in through the callback that confirms before the purge locks the account cancels it and keeps a usable session',
      async () => {
        const userId = await account('member');
        await withPreferences(userId);
        const accountId = await linkGithub(userId);
        const callback = await githubSignIn(userId, accountId);
        await dueNow(userId);
        const before = await deadlocks();
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from user_preferences where user_id = $1 for update', [
          userId,
        ]);
        const purge = purgeAccount(userId);
        expect(await waitingOnLocks(1)).toBe(true);
        const res = await callback();
        await holder.unsafe('commit');
        expect(await purge).toBe('not_due');
        expect(res.headers.get('location')).toContain('/dashboard');
        const session = sessionCookieOf(res);
        expect(session).not.toBeNull();
        const { user } = await appContext().sessions.validate(session ?? '');
        expect(user?.id).toBe(userId);
        expect(await dueAt(userId)).toBeNull();
        expect(await deletedAudits(userId)).toEqual([]);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a sign-in through the callback while the purge holds the account confirms no session',
      async () => {
        const userId = await account('member');
        await withPreferences(userId);
        const accountId = await linkGithub(userId);
        const callback = await githubSignIn(userId, accountId);
        await dueNow(userId);
        const before = await deadlocks();
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from users where id = $1 for key share', [userId]);
        const purge = purgeAccount(userId);
        expect(await waitingOnLocks(1)).toBe(true);
        const signIn = callback();
        expect(await waitingOnLocks(2)).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('purged');
        const res = await signIn;
        expect(sessionCookieOf(res)).toBeNull();
        expect(res.headers.get('location') ?? '').not.toContain('/dashboard');
        expect(await rowsOf('select id from sessions where user_id = $1', [userId])).toEqual([]);
        expect((await deletedAudits(userId)).length).toBe(1);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a purge that commits while the provider answers an in-flight sign-in leaves no session on the purged id, and the identity signs up again under a new id',
      async () => {
        const userId = await account('member');
        await withPreferences(userId);
        const accountId = await linkGithub(userId);
        const outcomes: string[] = [];
        const callback = await githubSignIn(userId, accountId, async () => {
          outcomes.push(await purgeAccount(userId));
        });
        await dueNow(userId);
        const before = await deadlocks();
        const res = await callback();
        expect(outcomes).toEqual(['purged']);
        expect(await rowsOf('select id from users where id = $1', [userId])).toEqual([]);
        expect(await rowsOf('select id from sessions where user_id = $1', [userId])).toEqual([]);
        const { user } = await appContext().sessions.validate(sessionCookieOf(res) ?? '');
        expect(user?.id).toBeDefined();
        expect(user?.id).not.toBe(userId);
        expect(
          await rowsOf('select user_id from user_providers where provider_account_id = $1', [
            accountId,
          ])
        ).toEqual([{ user_id: user?.id }]);
        expect((await deletedAudits(userId)).length).toBe(1);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a recipient accepting the car while the purge waits is not aborted, and the purge then goes ahead',
      async () => {
        const from = await account('member');
        const to = await account('member');
        await withPreferences(from, to);
        const car = await seedCarOf(from);
        await appContext()
          .asyncDb.insert(vehicleTransfers)
          .values({
            id: `${from}-transfer`,
            vehicleId: car,
            vehicleName: 'Up',
            fromUserId: from,
            toUserId: to,
            expiresAt: new Date(Date.now() + 86_400_000),
          });
        await dueNow(from);
        await holder.unsafe('begin');
        await holder.unsafe(
          'select 1 from user_preferences where user_id in ($1, $2) for key share',
          [from, to]
        );
        await holder.unsafe('select 1 from vehicle_transfers where id = $1 for no key update', [
          `${from}-transfer`,
        ]);
        await holder.unsafe('select 1 from vehicles where id = $1 for no key update', [car]);
        const purge = purgeAccount(from);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe("update vehicle_transfers set status = 'accepted' where id = $1", [
          `${from}-transfer`,
        ]);
        await holder.unsafe('update vehicles set user_id = $1 where id = $2', [to, car]);
        await holder.unsafe(
          "insert into share_notifications (id, user_id, vehicle_id, kind, vehicle_name, person_id, created_at) values ($1, $2, $3, 'transfer_accepted', 'Up', $4, $5)",
          [`${from}-accepted`, from, car, to, Date.now()]
        );
        await holder.unsafe('commit');
        expect(await purge).toBe('purged');
        expect(await rowsOf('select user_id from vehicles where id = $1', [car])).toEqual([
          { user_id: to },
        ]);
      },
      TEST_TIMEOUT_MS
    );

    async function sharedCarOf(owner: string): Promise<{ car: string; editor: string }> {
      const editor = await account('member');
      await withPreferences(owner);
      const car = await seedCarOf(owner);
      await appContext()
        .asyncDb.insert(vehicleShares)
        .values({
          id: `${owner}-share`,
          vehicleId: car,
          ownerId: owner,
          sharedWithId: editor,
          level: 'editor',
          status: 'accepted',
        });
      return { car, editor };
    }

    test(
      "an editor's expense saved while the purge waits on the car is not aborted, and the purge stays blocked",
      async () => {
        const owner = await account('member');
        const { car, editor } = await sharedCarOf(owner);
        await dueNow(owner);
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from user_preferences where user_id = $1 for key share', [
          owner,
        ]);
        await holder.unsafe('select 1 from vehicles where id = $1 and user_id = $2 for share', [
          car,
          owner,
        ]);
        await holder.unsafe(
          "insert into expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount) values ($1, $2, $3, $4, 'fuel', $5, 4200)",
          [`${owner}-expense`, car, owner, editor, nowSecond()]
        );
        const purge = purgeAccount(owner);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('shared');
        expect(await rowsOf('select id from expenses where id = $1', [`${owner}-expense`])).toEqual(
          [{ id: `${owner}-expense` }]
        );
        expect(await deletedAudits(owner)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      "a grant of the leaver's role committed while the purge waits keeps the role and the grant",
      async () => {
        const author = await account('member');
        const bystander = await account('member');
        const role = `${author}-role`;
        await appContext()
          .asyncDb.insert(roles)
          .values({ id: role, scope: 'server', name: 'Auditor', ownerUserId: author });
        await appContext()
          .asyncDb.insert(rolePermissions)
          .values({ roleId: role, permission: 'server.audit.read' });
        await dueNow(author);
        await holder.unsafe('begin');
        await holder.unsafe(
          'insert into role_assignments (id, user_id, role_id, scope_id) values ($1, $2, $3, null)',
          [`${bystander}-grant`, bystander, role]
        );
        const purge = purgeAccount(author);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('purged');
        expect(await rowsOf('select id, owner_user_id from roles where id = $1', [role])).toEqual([
          { id: role, owner_user_id: null },
        ]);
        expect(
          await rowsOf('select user_id from role_assignments where id = $1', [`${bystander}-grant`])
        ).toEqual([{ user_id: bystander }]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a full admin losing one admin permission under the role-managers lock leaves the purge blocked',
      async () => {
        const { leaving, staying } = await twoAdmins();
        await dueNow(leaving);
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holderOverride(staying, FULL_ADMIN_ONLY, 'deny');
        const purge = purgeAccount(leaving);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('last_admin');
        expect(await rowsOf('select id from users where id = $1', [leaving])).toEqual([
          { id: leaving },
        ]);
        expect(await deletedAudits(leaving)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    async function dueReminderOf(owner: string, split: boolean): Promise<string> {
      await withPreferences(owner);
      const cars = [await seedCarOf(owner)];
      if (split) {
        cars.push(`${owner}-car-2`);
        await appContext()
          .asyncDb.insert(vehicles)
          .values({ id: `${owner}-car-2`, userId: owner, make: 'VW', model: 'Polo', year: 2021 });
      }
      const reminder = `${owner}-reminder`;
      await watcher.unsafe(
        "insert into reminders (id, user_id, name, type, frequency, start_date, next_due_date, expense_amount, expense_category, expense_split_config) values ($1, $2, 'Tax', 'expense', 'monthly', $3, $3, 1000, 'misc', $4::jsonb)",
        [
          reminder,
          owner,
          nowSecond() - 86_400,
          split ? JSON.stringify({ method: 'even', vehicleIds: cars }) : null,
        ]
      );
      for (const car of cars) {
        await watcher.unsafe(
          'insert into reminder_vehicles (reminder_id, vehicle_id) values ($1, $2)',
          [reminder, car]
        );
      }
      await dueNow(owner);
      return reminder;
    }

    async function sessionCookieFor(userId: string): Promise<string> {
      const now = nowSecond();
      const session = await appContext().sessions.create(userId, {
        createdAt: now,
        lastSeenAt: now,
        device: null,
        network: null,
        signInMethod: 'github',
      });
      return `${SESSION_COOKIE_NAME}=${session.id}`;
    }

    async function postAs(
      userId: string
    ): Promise<(path: string, body?: unknown) => Promise<Response>> {
      const { app } = await import('../../../app');
      const { CONFIG } = await import('../../../config');
      const config = CONFIG as unknown as { disableRateLimit: boolean };
      const saved = config.disableRateLimit;
      config.disableRateLimit = true;
      spies.push({ mockRestore: () => (config.disableRateLimit = saved) });
      const cookie = await sessionCookieFor(userId);
      return async (path, body) =>
        app.request(path, {
          method: 'POST',
          headers: {
            Cookie: cookie,
            'Sec-Fetch-Site': 'same-origin',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    }

    async function bookingRoute(
      userId: string
    ): Promise<(timeZone?: string) => Promise<{ status: number; booked: number }>> {
      const post = await postAs(userId);
      return async (timeZone) => {
        const query = timeZone ? `?timeZone=${encodeURIComponent(timeZone)}` : '';
        const res = await post(`/api/v1/reminders/trigger${query}`);
        const body = (await res.json()) as { data?: { createdExpenses: unknown[] } };
        return { status: res.status, booked: body.data?.createdExpenses.length ?? -1 };
      };
    }

    async function waitsOn(table: string, count = 1): Promise<boolean> {
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        const rows = (await watcher.unsafe(
          "select count(distinct a.pid)::int as n from pg_stat_activity a join pg_locks l on l.pid = a.pid join pg_class c on c.oid = l.relation where a.datname = current_database() and a.wait_event_type = 'Lock' and l.locktype = 'tuple' and c.relname = $1",
          [table]
        )) as { n: number }[];
        if ((rows[0]?.n ?? 0) >= count) return true;
        await sleep(20);
      }
      return false;
    }

    async function untilBlocked(count: number): Promise<void> {
      if (!(await waitingOnLocks(count))) {
        throw new Error(
          `Expected ${count} database calls waiting on a lock; the race never formed`
        );
      }
    }

    async function purgeHoldingItsCars(
      owner: string
    ): Promise<{ purge: Promise<string>; release: () => void }> {
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const unspied = rowLocks.lockRows;
      let armed = true;
      spies.push(
        spyOn(rowLocks, 'lockRows').mockImplementation(async (db, strength, queries) => {
          if (armed) {
            armed = false;
            reached.resolve();
            await gate.promise;
          }
          return unspied(db, strength, queries);
        }),
        { mockRestore: () => gate.resolve() }
      );
      const purge = purgeAccount(owner);
      await Promise.race([reached.promise, purge]);
      if (armed) throw new Error('The purge finished before it reached its gate');
      return { purge, release: () => gate.resolve() };
    }

    async function bookedNothingLeft(owner: string, reminder: string): Promise<void> {
      expect(await rowsOf('select id from expenses where user_id = $1', [owner])).toEqual([]);
      expect(await rowsOf('select id from reminders where id = $1', [reminder])).toEqual([]);
      expect((await deletedAudits(owner)).length).toBe(1);
    }

    for (const [kind, split, timeZone, booked] of [
      ['a split booking', true, 'Europe/Berlin', 2],
      ['a single-car booking', false, undefined, 1],
    ] as const) {
      test(
        `${kind} through the trigger route takes its cars before its reminder, so the purge waits at the cars and then goes ahead, without a deadlock`,
        async () => {
          const owner = await account('member');
          const reminder = await dueReminderOf(owner, split);
          const trigger = await bookingRoute(owner);
          const before = await deadlocks();
          await holder.unsafe('begin');
          await holder.unsafe('select 1 from reminders where id = $1 for update', [reminder]);
          const booking = trigger(timeZone);
          expect(await waitsOn('reminders')).toBe(true);
          const purge = purgeAccount(owner);
          expect(await waitsOn('vehicles')).toBe(true);
          await holder.unsafe('commit');
          expect(await booking).toEqual({ status: 200, booked });
          expect(await purge).toBe('purged');
          await bookedNothingLeft(owner, reminder);
          expect(await deadlocks()).toBe(before);
        },
        TEST_TIMEOUT_MS
      );
    }

    test(
      'a single-car booking through the trigger route that holds the reminder and then books on the car finishes, and the purge waiting at the car then goes ahead, without a deadlock',
      async () => {
        const owner = await account('member');
        const reminder = await dueReminderOf(owner, false);
        const trigger = await bookingRoute(owner);
        const before = await deadlocks();
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from users where id = $1 for update', [owner]);
        const booking = trigger();
        expect(await waitsOn('users')).toBe(true);
        const purge = purgeAccount(owner);
        expect(await waitsOn('vehicles')).toBe(true);
        await holder.unsafe('commit');
        expect(await booking).toEqual({ status: 200, booked: 1 });
        expect(await purge).toBe('purged');
        await bookedNothingLeft(owner, reminder);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    for (const [kind, split, timeZone, waitsAt] of [
      ['a split booking', true, undefined, 'vehicles'],
      ['a single-car booking', false, undefined, 'vehicles'],
      ['a split booking that saves its time zone', true, 'Europe/Berlin', 'users'],
      ['a single-car booking that saves its time zone', false, 'Europe/Berlin', 'users'],
    ] as const) {
      test(
        `${kind} through the trigger route behind a purge that holds the account waits at ${waitsAt}, then books nothing, without a deadlock`,
        async () => {
          const owner = await account('member');
          const reminder = await dueReminderOf(owner, split);
          const trigger = await bookingRoute(owner);
          const sessionId = await signedIn(owner);
          const before = await deadlocks();
          await blocker.unsafe('begin');
          await blocker.unsafe('select 1 from sessions where id = $1 for share', [sessionId]);
          const purge = purgeAccount(owner);
          expect(await waitsOn('sessions')).toBe(true);
          const booking = trigger(timeZone);
          expect(await waitsOn(waitsAt)).toBe(true);
          await blocker.unsafe('commit');
          expect(await purge).toBe('purged');
          expect((await booking).booked).toBe(0);
          await bookedNothingLeft(owner, reminder);
          expect(await deadlocks()).toBe(before);
        },
        TEST_TIMEOUT_MS
      );
    }

    async function mileageReminderOf(
      owner: string,
      type: 'expense' | 'notification' = 'expense'
    ): Promise<string> {
      await withPreferences(owner);
      const car = await seedCarOf(owner);
      const reminder = `${owner}-mileage`;
      await watcher.unsafe(
        "insert into reminders (id, user_id, name, type, frequency, trigger_mode, interval_mileage, last_service_odometer, next_due_odometer, start_date, expense_amount, expense_category) values ($1, $2, 'Oil', $3, 'custom', 'mileage', 5000, 30000, 35000, $4, 1000, 'misc')",
        [reminder, owner, type, nowSecond() - 86_400]
      );
      await watcher.unsafe(
        'insert into reminder_vehicles (reminder_id, vehicle_id) values ($1, $2)',
        [reminder, car]
      );
      await watcher.unsafe(
        'insert into odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) values ($1, $2, $3, 35200, $4)',
        [`${car}-reading`, car, owner, nowSecond() - 3600]
      );
      await dueNow(owner);
      return reminder;
    }

    test(
      'a mileage booking through the trigger route takes its car before its reminder, so the purge waits at the car and then goes ahead, without a deadlock',
      async () => {
        const owner = await account('member');
        const reminder = await mileageReminderOf(owner);
        const trigger = await bookingRoute(owner);
        const before = await deadlocks();
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from reminders where id = $1 for update', [reminder]);
        const booking = trigger();
        expect(await waitsOn('reminders')).toBe(true);
        const purge = purgeAccount(owner);
        expect(await waitsOn('vehicles')).toBe(true);
        await holder.unsafe('commit');
        expect(await booking).toEqual({ status: 200, booked: 1 });
        expect(await purge).toBe('purged');
        await bookedNothingLeft(owner, reminder);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a mileage booking through the trigger route that starts while the purge holds the car waits at the car, then books nothing, without a deadlock',
      async () => {
        const owner = await account('member');
        const reminder = await mileageReminderOf(owner);
        const trigger = await bookingRoute(owner);
        const before = await deadlocks();
        const { purge, release } = await purgeHoldingItsCars(owner);
        const booking = trigger();
        await untilBlocked(1);
        expect(await waitsOn('vehicles')).toBe(true);
        release();
        expect(await purge).toBe('purged');
        expect(await booking).toEqual({ status: 200, booked: 0 });
        await bookedNothingLeft(owner, reminder);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    function triggerPausedAroundItsClaim(): {
      beforeClaim: Promise<void>;
      claim: () => Promise<void>;
      resume: () => void;
    } {
      const beforeClaim = Promise.withResolvers<void>();
      const claimGate = Promise.withResolvers<void>();
      const claimed = Promise.withResolvers<void>();
      const resumeGate = Promise.withResolvers<void>();
      const repo = repos().reminders;
      const original = repo.stillDueAt.bind(repo);
      spies.push(
        spyOn(repo, 'stillDueAt').mockImplementation(async (...args) => {
          beforeClaim.resolve();
          await claimGate.promise;
          const stillDue = await original(...args);
          claimed.resolve();
          await resumeGate.promise;
          return stillDue;
        }),
        {
          mockRestore: () => {
            claimGate.resolve();
            resumeGate.resolve();
          },
        }
      );
      return {
        beforeClaim: beforeClaim.promise,
        claim: () => {
          claimGate.resolve();
          return claimed.promise;
        },
        resume: () => resumeGate.resolve(),
      };
    }

    test(
      'a mileage booking whose reminder moves to a later car before its claim holds the car it books on, so the purge waits at that car and then goes ahead, without a deadlock',
      async () => {
        const owner = await account('member');
        const reminder = await mileageReminderOf(owner);
        const moved = `${owner}-car-b`;
        await appContext()
          .asyncDb.insert(vehicles)
          .values({ id: moved, userId: owner, make: 'VW', model: 'Polo', year: 2021 });
        const trigger = await bookingRoute(owner);
        const before = await deadlocks();
        const paused = triggerPausedAroundItsClaim();
        const booking = trigger();
        expect(
          await Promise.race([paused.beforeClaim.then(() => true), booking.then(() => false)])
        ).toBe(true);
        await watcher.unsafe(
          'update reminder_vehicles set vehicle_id = $1 where reminder_id = $2',
          [moved, reminder]
        );
        await paused.claim();
        const purge = purgeAccount(owner);
        expect(await waitsOn('vehicles')).toBe(true);
        paused.resume();
        expect(await booking).toEqual({ status: 200, booked: 1 });
        expect(await purge).toBe('purged');
        await bookedNothingLeft(owner, reminder);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a notification-only mileage reminder through the trigger route is claimed and notified while another transaction holds its car, since it books nothing on the car',
      async () => {
        const owner = await account('member');
        const reminder = await mileageReminderOf(owner, 'notification');
        const notify = await postAs(owner);
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from vehicles where id = $1 for update', [`${owner}-car`]);
        const notifying = notify('/api/v1/reminders/trigger');
        const outcome = await Promise.race([
          notifying.then(async (res) => {
            const body = (await res.json()) as { data: { notifications: unknown[] } };
            return { status: res.status, notified: body.data.notifications.length };
          }),
          sleep(WAIT_LIMIT_MS).then(() => 'still waiting behind the held car'),
        ]);
        await holder.unsafe('commit');
        await notifying;
        expect(outcome).toEqual({ status: 200, notified: 1 });
        expect(
          await rowsOf('select user_id from reminder_notifications where reminder_id = $1', [
            reminder,
          ])
        ).toEqual([{ user_id: owner }]);
      },
      TEST_TIMEOUT_MS
    );

    async function ownerAndInvitee(): Promise<{ owner: string; invitee: string; car: string }> {
      const owner = await account('member');
      const invitee = await account('member');
      await withPreferences(owner, invitee);
      const car = await seedCarOf(owner);
      await dueNow(owner);
      return { owner, invitee, car };
    }

    async function expiredInvite(car: string, owner: string, invitee: string): Promise<string> {
      const share = `${car}-invite`;
      await appContext()
        .asyncDb.insert(vehicleShares)
        .values({
          id: share,
          vehicleId: car,
          ownerId: owner,
          sharedWithId: invitee,
          level: 'viewer',
          status: 'pending',
          expiresAt: new Date(Date.now() - 86_400_000),
        });
      await watcher.unsafe(
        "insert into share_notifications (id, user_id, vehicle_id, kind, vehicle_name, person_id, level, created_at) values ($1, $2, $3, 'invited', 'Up', $4, 'viewer', $5)",
        [`${share}-notice`, invitee, car, owner, Date.now()]
      );
      return share;
    }

    const sharesOn = (car: string) =>
      rowsOf('select id, status from vehicle_shares where vehicle_id = $1 order by id', [car]);

    async function renewedPending(share: string): Promise<void> {
      const [row] = await appContext()
        .asyncDb.select({ status: vehicleShares.status, expiresAt: vehicleShares.expiresAt })
        .from(vehicleShares)
        .where(eq(vehicleShares.id, share));
      expect(row?.status).toBe('pending');
      expect(row?.expiresAt?.getTime() ?? 0).toBeGreaterThan(Date.now());
    }

    async function pollUntil<T>(probe: () => Promise<T | undefined>, failure: string): Promise<T> {
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        const found = await probe();
        if (found !== undefined) return found;
      }
      throw new Error(failure);
    }

    async function blocks(blockerPid: number, pid: number): Promise<boolean> {
      const rows = (await watcher.unsafe(
        'select $1::int = any(pg_blocking_pids($2::int)) as blocked',
        [blockerPid, pid]
      )) as { blocked: boolean }[];
      return rows[0]?.blocked === true;
    }

    async function routeWaitingOnTheHolder(): Promise<number> {
      const rows = (await holder.unsafe('select pg_backend_pid() as pid')) as { pid: number }[];
      const holderPid = rows[0]?.pid ?? -1;
      return pollUntil(async () => {
        const waiting = (await watcher.unsafe(
          'select distinct pid from pg_locks where not granted and $1::int = any(pg_blocking_pids(pid))',
          [holderPid]
        )) as { pid: number }[];
        return waiting.length === 1 ? waiting[0]?.pid : undefined;
      }, `No route call waited behind the holder (backend ${holderPid})`);
    }

    const purgeScope = new AsyncLocalStorage<true>();

    async function purgeBlockedBehind(
      owner: string,
      routePid: number
    ): Promise<{ purge: Promise<string> }> {
      const reached = Promise.withResolvers<number>();
      const gate = Promise.withResolvers<void>();
      const unspied = rowLocks.lockAll;
      let gated = false;
      spies.push(
        spyOn(rowLocks, 'lockAll').mockImplementation(async (db, targets) => {
          if (purgeScope.getStore() && !gated) {
            gated = true;
            const [row] = await rawAll<{ pid: number }>(db, sql`select pg_backend_pid() as pid`);
            reached.resolve(row?.pid ?? -1);
            await gate.promise;
          }
          return unspied(db, targets);
        }),
        { mockRestore: () => gate.resolve() }
      );
      const purge = purgeScope.run(true, () => purgeAccount(owner));
      const purgePid = await Promise.race([reached.promise, purge.then(() => -1)]);
      if (!gated) throw new Error('The purge finished before it reached its gate');
      gate.resolve();
      await pollUntil(
        async () => ((await blocks(routePid, purgePid)) ? true : undefined),
        `The purge (backend ${purgePid}) never waited behind the route (backend ${routePid})`
      );
      return { purge };
    }

    async function remindersUnlocked(owner: string): Promise<boolean> {
      return watcher
        .unsafe('select id from reminders where user_id = $1 for key share nowait', [owner])
        .then(
          () => true,
          () => false
        );
    }

    async function stillScheduled(owner: string, car: string): Promise<void> {
      expect(await rowsOf('select id from vehicles where id = $1', [car])).toEqual([{ id: car }]);
      expect(await dueAt(owner)).not.toBeNull();
      expect(await deletedAudits(owner)).toEqual([]);
    }

    test(
      'an invite through the share route that holds the car first is created, and the purge waiting at the car then stays blocked, without a deadlock',
      async () => {
        const { owner, invitee, car } = await ownerAndInvitee();
        await watcher.unsafe(
          "insert into reminders (id, user_id, name, type, frequency, start_date, next_due_date, expense_amount, expense_category) values ($1, $2, 'Tax', 'expense', 'monthly', $3, $3, 1000, 'misc')",
          [`${owner}-reminder`, owner, nowSecond() + 86_400]
        );
        const invite = await postAs(owner);
        const before = await deadlocks();
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from users where id = $1 for update', [invitee]);
        const created = invite('/api/v1/shares', {
          vehicleId: car,
          email: `${invitee}@vroom.test`,
          level: 'viewer',
        });
        const { purge } = await purgeBlockedBehind(owner, await routeWaitingOnTheHolder());
        expect(await remindersUnlocked(owner)).toBe(true);
        await holder.unsafe('commit');
        expect((await created).status).toBe(201);
        expect(await purge).toBe('shared');
        expect(await sharesOn(car)).toEqual([{ id: expect.any(String), status: 'pending' }]);
        await stillScheduled(owner, car);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an invite through the share route that starts while the purge holds the car waits at the car and is refused once the car is gone, without a deadlock',
      async () => {
        const { owner, invitee, car } = await ownerAndInvitee();
        const invite = await postAs(owner);
        const before = await deadlocks();
        const { purge, release } = await purgeHoldingItsCars(owner);
        const created = invite('/api/v1/shares', {
          vehicleId: car,
          email: `${invitee}@vroom.test`,
          level: 'viewer',
        });
        await untilBlocked(1);
        expect(await waitsOn('vehicles')).toBe(true);
        release();
        expect(await purge).toBe('purged');
        expect((await created).status).toBe(400);
        expect(await sharesOn(car)).toEqual([]);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a resend of an expired invite through the share route that holds the car first renews it, and the purge waiting at the car then stays blocked, without a deadlock',
      async () => {
        const { owner, invitee, car } = await ownerAndInvitee();
        const share = await expiredInvite(car, owner, invitee);
        const resend = await postAs(owner);
        const before = await deadlocks();
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from users where id = $1 for update', [invitee]);
        const renewed = resend(`/api/v1/shares/${share}/resend`);
        expect(await waitsOn('users')).toBe(true);
        const purge = purgeAccount(owner);
        expect(await waitsOn('vehicles')).toBe(true);
        await holder.unsafe('commit');
        expect((await renewed).status).toBe(200);
        expect(await purge).toBe('shared');
        await renewedPending(share);
        await stillScheduled(owner, car);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a resend of an expired invite through the share route that starts while the purge holds the car waits at the car, and the blocked purge lets it renew, without a deadlock',
      async () => {
        const { owner, invitee, car } = await ownerAndInvitee();
        const share = await expiredInvite(car, owner, invitee);
        const resend = await postAs(owner);
        const before = await deadlocks();
        const { purge, release } = await purgeHoldingItsCars(owner);
        const renewed = resend(`/api/v1/shares/${share}/resend`);
        await untilBlocked(1);
        expect(await waitsOn('vehicles')).toBe(true);
        release();
        expect(await purge).toBe('shared');
        expect((await renewed).status).toBe(200);
        await renewedPending(share);
        await stillScheduled(owner, car);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a decline of an expired invite through the share route that holds the car first is saved, and the purge waiting at the car then stays blocked by the declined row, without a deadlock',
      async () => {
        const { owner, invitee, car } = await ownerAndInvitee();
        const share = await expiredInvite(car, owner, invitee);
        const decline = await postAs(invitee);
        const before = await deadlocks();
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from share_notifications where id = $1 for update', [
          `${share}-notice`,
        ]);
        const declined = decline(`/api/v1/shares/${share}/decline`);
        expect(await waitsOn('share_notifications')).toBe(true);
        const purge = purgeAccount(owner);
        expect(await waitsOn('vehicles')).toBe(true);
        await holder.unsafe('commit');
        expect((await declined).status).toBe(200);
        expect(await purge).toBe('shared');
        expect(await sharesOn(car)).toEqual([{ id: share, status: 'declined' }]);
        await stillScheduled(owner, car);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a decline of an expired invite through the share route that starts while the purge holds the car waits at the car, and the blocked purge lets it through, without a deadlock',
      async () => {
        const { owner, invitee, car } = await ownerAndInvitee();
        const share = await expiredInvite(car, owner, invitee);
        const decline = await postAs(invitee);
        const before = await deadlocks();
        const { purge, release } = await purgeHoldingItsCars(owner);
        const declined = decline(`/api/v1/shares/${share}/decline`);
        await untilBlocked(1);
        expect(await waitsOn('vehicles')).toBe(true);
        release();
        expect(await purge).toBe('shared');
        expect((await declined).status).toBe(200);
        expect(await sharesOn(car)).toEqual([{ id: share, status: 'declined' }]);
        await stillScheduled(owner, car);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    async function splitByLeaver(): Promise<{ leaver: string; owner: string; cars: string[] }> {
      const leaver = await account('member');
      const owner = await account('member');
      await withPreferences(leaver, owner);
      const cars = [`${owner}-car-a`, `${owner}-car-b`, `${owner}-car-c`];
      for (const car of cars) {
        await appContext()
          .asyncDb.insert(vehicles)
          .values({ id: car, userId: owner, make: 'VW', model: 'Up', year: 2020 });
      }
      for (const car of cars.slice(0, 2)) {
        await watcher.unsafe(
          "insert into expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount, group_id, group_total, split_method, updated_at) values ($1, $2, $3, $4, 'maintenance', $5, 4200, $6, 8400, 'even', $5)",
          [`${car}-leg`, car, owner, leaver, nowSecond(), `${owner}-split`]
        );
      }
      await dueNow(leaver);
      return { leaver, owner, cars };
    }

    async function addLeg(conn: ReservedSQL, car: string, owner: string, leaver: string) {
      await conn.unsafe(
        "insert into expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount, group_id, group_total, split_method) values ($1, $2, $3, $4, 'maintenance', $5, 2800, $6, 8400, 'even')",
        [`${car}-leg`, car, owner, leaver, nowSecond(), `${owner}-split`]
      );
    }

    interface Credit {
      id: string;
      created_by: string | null;
      deleted_at: unknown;
      updated_at: unknown;
    }

    const creditsOf = async (owner: string) =>
      (await rowsOf(
        'select id, created_by, created_by_deleted_at as deleted_at, updated_at from expenses where group_id = $1 order by id',
        [`${owner}-split`]
      )) as Credit[];

    test(
      'a leg crediting the former member that commits while the purge waits on the account is credited to a former member',
      async () => {
        const { leaver, owner, cars } = await splitByLeaver();
        const before = await deadlocks();
        await holder.unsafe('begin');
        await addLeg(holder, cars[2] as string, owner, leaver);
        const purge = purgeAccount(leaver);
        expect(await waitsOn('users')).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('purged');
        const credits = await creditsOf(owner);
        expect(credits.map((leg) => [leg.id, leg.created_by, leg.deleted_at === null])).toEqual(
          cars.map((car) => [`${car}-leg`, null, false])
        );
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a leg crediting the former member queued behind a purge that holds the account is refused, without a deadlock',
      async () => {
        const { leaver, owner, cars } = await splitByLeaver();
        const sessionId = await signedIn(leaver);
        const before = await deadlocks();
        await blocker.unsafe('begin');
        await blocker.unsafe('select 1 from sessions where id = $1 for share', [sessionId]);
        const purge = purgeAccount(leaver);
        expect(await waitsOn('sessions')).toBe(true);
        await holder.unsafe('begin');
        const added = addLeg(holder, cars[2] as string, owner, leaver).then(
          () => 'inserted',
          () => 'refused'
        );
        expect(await waitsOn('users')).toBe(true);
        await blocker.unsafe('commit');
        expect(await purge).toBe('purged');
        expect(await added).toBe('refused');
        await holder.unsafe('rollback');
        expect(
          (await creditsOf(owner)).map((leg) => [leg.created_by, leg.deleted_at === null])
        ).toEqual([
          [null, false],
          [null, false],
        ]);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      "an owner's edit of an expense the former member added, in flight while the purge credits it, is kept and followed by a later version, without a deadlock",
      async () => {
        const { leaver, owner, cars } = await splitByLeaver();
        const single = `${cars[2]}-single`;
        await watcher.unsafe(
          "insert into expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount, updated_at) values ($1, $2, $3, $4, 'fuel', $5, 4200, $5)",
          [single, cars[2], owner, leaver, nowSecond()]
        );
        const edited = nowSecond() + 60;
        const before = await deadlocks();
        await holder.unsafe('begin');
        await holder.unsafe(
          'update expenses set expense_amount = 4300, updated_at = $1 where id = $2',
          [edited, single]
        );
        const purge = purgeAccount(leaver);
        expect(await waitsOn('expenses')).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('purged');
        expect(await deadlocks()).toBe(before);
        const [row] = (await rowsOf(
          'select created_by, expense_amount, updated_at from expenses where id = $1',
          [single]
        )) as { created_by: string | null; expense_amount: unknown; updated_at: unknown }[];
        expect(row?.created_by).toBeNull();
        expect(Number(row?.expense_amount)).toBe(4300);
        expect(Number(row?.updated_at)).toBeGreaterThan(edited);
      },
      TEST_TIMEOUT_MS
    );

    async function storageOf(
      userId: string,
      status: 'active' | 'disabled' = 'active'
    ): Promise<string> {
      const provider = `${userId}-storage`;
      await appContext().asyncDb.insert(userProviders).values({
        id: provider,
        userId,
        domain: 'storage',
        providerType: 's3',
        displayName: 'Bucket',
        credentials: '',
        status,
      });
      return provider;
    }

    async function photoRefIn(
      conn: ReservedSQL,
      photo: string,
      owner: string,
      car: string,
      provider: string
    ): Promise<void> {
      await conn.unsafe(
        "insert into photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) values ($1, $2, 'vehicle', $3, 'a.jpg', 'image/jpeg', 3)",
        [photo, owner, car]
      );
      await conn.unsafe(
        "insert into photo_refs (id, photo_id, provider_id, storage_ref, status) values ($1, $2, $3, 'VROOM/a.jpg', 'active')",
        [`${photo}-ref`, photo, provider]
      );
    }

    test(
      "a ref from another account's car to the leaving storage committed while the purge waits on that storage keeps the request blocked",
      async () => {
        const leaving = await account('member');
        const other = await account('member');
        await withPreferences(leaving, other);
        const car = await seedCarOf(other);
        const provider = await storageOf(leaving);
        await storageOf(other);
        await dueNow(leaving);
        const before = await deadlocks();
        await holder.unsafe('begin');
        await photoRefIn(holder, `${other}-photo`, other, car, provider);
        const purge = purgeAccount(leaving);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('photos_elsewhere');
        expect(await rowsOf('select id from user_providers where id = $1', [provider])).toEqual([
          { id: provider },
        ]);
        expect(
          await rowsOf('select id from photo_refs where provider_id = $1', [provider])
        ).toEqual([{ id: `${other}-photo-ref` }]);
        expect(await dueAt(leaving)).not.toBeNull();
        expect(await deletedAudits(leaving)).toEqual([]);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a ref to the leaving storage queued behind a purge that holds it is refused once the storage is gone, without a deadlock',
      async () => {
        const leaving = await account('member');
        const other = await account('member');
        await withPreferences(leaving, other);
        const car = await seedCarOf(other);
        const provider = await storageOf(leaving);
        const sessionId = await signedIn(leaving);
        await dueNow(leaving);
        const before = await deadlocks();
        await blocker.unsafe('begin');
        await blocker.unsafe('select 1 from sessions where id = $1 for share', [sessionId]);
        const purge = purgeAccount(leaving);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe('begin');
        const insert = photoRefIn(holder, `${other}-photo`, other, car, provider).then(
          () => 'inserted',
          () => 'refused'
        );
        expect(await waitingOnLocks(2)).toBe(true);
        await blocker.unsafe('commit');
        expect(await purge).toBe('purged');
        expect(await insert).toBe('refused');
        await holder.unsafe('rollback');
        expect(
          await rowsOf('select id from photo_refs where provider_id = $1', [provider])
        ).toEqual([]);
        expect((await deletedAudits(leaving)).length).toBe(1);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    async function photoAtLeavingStorage(other: string, provider: string): Promise<string> {
      const car = await seedCarOf(other);
      const photo = `${other}-photo`;
      await photoRefIn(watcher, photo, other, car, provider);
      return photo;
    }

    async function repointOf(
      leaving: string,
      other: string,
      photo: string,
      target: string
    ): Promise<Repoint> {
      const db = appContext().asyncDb;
      const [request] = await db
        .select({ dueAt: users.deletionDueAt })
        .from(users)
        .where(eq(users.id, leaving));
      const [row] = await db.select().from(userProviders).where(eq(userProviders.id, target));
      if (!request?.dueAt || !row)
        throw new Error('The repoint needs a pending request and a target');
      return {
        request: { id: leaving, dueAt: request.dueAt },
        recipientId: other,
        refId: `${photo}-ref`,
        photoId: photo,
        entityType: 'vehicle',
        entityId: `${other}-car`,
        fromProviderId: `${leaving}-storage`,
        storageRef: 'VROOM/a.jpg',
        target: row,
        stored: { providerType: 's3', externalId: 'VROOM/copied.jpg' },
        now: new Date(),
      };
    }

    async function waiterBehind(pid: number, what: string): Promise<number> {
      return pollUntil(async () => {
        const waiting = (await watcher.unsafe(
          'select distinct pid from pg_locks where not granted and $1::int = any(pg_blocking_pids(pid))',
          [pid]
        )) as { pid: number }[];
        return waiting.length === 1 ? waiting[0]?.pid : undefined;
      }, `No ${what} waited behind backend ${pid}`);
    }

    async function backendPid(conn: ReservedSQL): Promise<number> {
      const rows = (await conn.unsafe('select pg_backend_pid() as pid')) as { pid: number }[];
      return rows[0]?.pid ?? -1;
    }

    const refsOfPhoto = (photo: string) =>
      rowsOf('select provider_id, storage_ref from photo_refs where photo_id = $1', [photo]);

    const droppedAuditsFor = (userId: string) =>
      rowsOf(
        "select details from audit_events where action = 'account.photos_dropped' and target_id = $1",
        [userId]
      );

    const repointScope = new AsyncLocalStorage<true>();

    async function repointHeldOpen(
      move: Repoint
    ): Promise<{ repoint: Promise<RepointOutcome>; pid: number; release: () => void }> {
      const reached = Promise.withResolvers<number>();
      const gate = Promise.withResolvers<void>();
      const unspied = rowLocks.lockAll;
      spies.push(
        spyOn(rowLocks, 'lockAll').mockImplementation(async (db, targets) => {
          await unspied(db, targets);
          if (!repointScope.getStore()) return;
          const [row] = await rawAll<{ pid: number }>(db, sql`select pg_backend_pid() as pid`);
          reached.resolve(row?.pid ?? -1);
          await gate.promise;
        }),
        { mockRestore: () => gate.resolve() }
      );
      const repoint = repointScope.run(true, () => repointToRecipient(move));
      const pid = await Promise.race([reached.promise, repoint.then(() => -1)]);
      if (pid === -1) throw new Error('The repoint finished before it held its locks');
      return { repoint, pid, release: () => gate.resolve() };
    }

    test(
      "a copy repoint holding the leaving storage makes the purge wait, and the purge then finds the photo at the recipient's storage",
      async () => {
        const leaving = await account('member');
        const other = await account('member');
        await withPreferences(leaving, other);
        const provider = await storageOf(leaving);
        const target = await storageOf(other);
        const photo = await photoAtLeavingStorage(other, provider);
        await dueNow(leaving);
        const before = await deadlocks();

        const held = await repointHeldOpen(await repointOf(leaving, other, photo, target));
        const purge = purgeAccount(leaving);
        await waiterBehind(held.pid, 'purge');
        held.release();

        expect(await held.repoint).toBe('repointed');
        expect(await purge).toBe('purged');
        expect(await refsOfPhoto(photo)).toEqual([
          { provider_id: target, storage_ref: 'VROOM/copied.jpg' },
        ]);
        expect(await droppedAuditsFor(other)).toEqual([]);
        expect((await deletedAudits(leaving)).length).toBe(1);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    async function repointBehindAPurge(
      leaving: string,
      move: Repoint
    ): Promise<{ purge: Promise<string>; repoint: Promise<RepointOutcome> }> {
      const sessionId = await signedIn(leaving);
      await blocker.unsafe('begin');
      await blocker.unsafe('select 1 from sessions where id = $1 for share', [sessionId]);
      const purge = purgeAccount(leaving);
      const purgePid = await waiterBehind(await backendPid(blocker), 'purge');
      const repoint = repointToRecipient(move);
      await waiterBehind(purgePid, 'repoint');
      await blocker.unsafe('commit');
      return { purge, repoint };
    }

    test(
      'a copy repoint queued behind a purge that holds the leaving storage goes ahead once the purge stays blocked on that photo',
      async () => {
        const leaving = await account('member');
        const other = await account('member');
        await withPreferences(leaving, other);
        const provider = await storageOf(leaving);
        const target = await storageOf(other);
        const photo = await photoAtLeavingStorage(other, provider);
        await dueNow(leaving);
        const before = await deadlocks();

        const { purge, repoint } = await repointBehindAPurge(
          leaving,
          await repointOf(leaving, other, photo, target)
        );

        expect(await purge).toBe('photos_elsewhere');
        expect(await repoint).toBe('repointed');
        expect(await refsOfPhoto(photo)).toEqual([
          { provider_id: target, storage_ref: 'VROOM/copied.jpg' },
        ]);
        expect(await rowsOf('select id from user_providers where id = $1', [provider])).toEqual([
          { id: provider },
        ]);
        expect(await deletedAudits(leaving)).toEqual([]);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a copy repoint queued behind a purge that drops the photo for want of storage finds the ref gone, and leaves none',
      async () => {
        const leaving = await account('member');
        const other = await account('member');
        await withPreferences(leaving, other);
        const provider = await storageOf(leaving);
        const target = await storageOf(other, 'disabled');
        const photo = await photoAtLeavingStorage(other, provider);
        await dueNow(leaving);
        const before = await deadlocks();

        const { purge, repoint } = await repointBehindAPurge(
          leaving,
          await repointOf(leaving, other, photo, target)
        );

        expect(await purge).toBe('purged');
        expect(await repoint).toBe('lost');
        expect(await refsOfPhoto(photo)).toEqual([]);
        expect(await rowsOf('select id from photos where id = $1', [photo])).toEqual([
          { id: photo },
        ]);
        expect(await droppedAuditsFor(other)).toEqual([{ details: '{"count":1}' }]);
        expect((await deletedAudits(leaving)).length).toBe(1);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );
    async function bothDue(): Promise<{
      leaving: string;
      other: string;
      photo: string;
      target: string;
    }> {
      const leaving = await account('member');
      const other = await account('member');
      await withPreferences(leaving, other);
      const provider = await storageOf(leaving);
      const target = await storageOf(other);
      const photo = await photoAtLeavingStorage(other, provider);
      await dueNow(leaving);
      await dueNow(other);
      return { leaving, other, photo, target };
    }

    test(
      "a copy repoint holding the recipient's car makes the recipient's own purge wait, then that purge removes the copied photo",
      async () => {
        const { leaving, other, photo, target } = await bothDue();
        const before = await deadlocks();

        const held = await repointHeldOpen(await repointOf(leaving, other, photo, target));
        const purge = purgeAccount(other);
        await waiterBehind(held.pid, 'recipient purge');
        held.release();

        expect(await held.repoint).toBe('repointed');
        expect(await purge).toBe('purged');
        expect(await refsOfPhoto(photo)).toEqual([]);
        expect(await rowsOf('select id from photos where id = $1', [photo])).toEqual([]);
        expect((await deletedAudits(other)).length).toBe(1);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      "a copy repoint queued behind the recipient's own purge finds the photo gone, and leaves no ref",
      async () => {
        const { leaving, other, photo, target } = await bothDue();
        const before = await deadlocks();

        const { purge, repoint } = await repointBehindAPurge(
          other,
          await repointOf(leaving, other, photo, target)
        );

        expect(await purge).toBe('purged');
        expect(await repoint).toBe('lost');
        expect(await refsOfPhoto(photo)).toEqual([]);
        expect(await rowsOf('select id from user_providers where id = $1', [target])).toEqual([]);
        expect(await dueAt(leaving)).not.toBeNull();
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'storage the recipient connects while the purge holds its locks waits for it, so the drop the purge records still holds',
      async () => {
        const leaving = await account('member');
        const other = await account('member');
        await withPreferences(leaving, other);
        const provider = await storageOf(leaving);
        const photo = await photoAtLeavingStorage(other, provider);
        await dueNow(leaving);
        const before = await deadlocks();
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from photos where id = $1 for update', [photo]);
        const purge = purgeAccount(leaving);
        const purgePid = await waiterBehind(await backendPid(holder), 'purge');
        const connect = blocker
          .unsafe(
            "insert into user_providers (id, user_id, domain, provider_type, display_name, credentials, status) values ($1, $2, 'storage', 's3', 'Bucket', '', 'active')",
            [`${other}-late-storage`, other]
          )
          .then(() => 'connected');
        await waiterBehind(purgePid, 'storage insert');
        await holder.unsafe('commit');

        expect(await purge).toBe('purged');
        expect(await connect).toBe('connected');
        expect(await refsOfPhoto(photo)).toEqual([]);
        expect(await droppedAuditsFor(other)).toEqual([{ details: '{"count":1}' }]);
        expect(
          await rowsOf('select id from user_providers where id = $1', [`${other}-late-storage`])
        ).toEqual([{ id: `${other}-late-storage` }]);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    async function copiesIntoFakeStorage(target: string): Promise<FakeStorageProvider> {
      const source = new FakeStorageProvider();
      spyOn(source, 'download').mockResolvedValue(Buffer.from('abc'));
      const destination = new FakeStorageProvider();
      const [row] = await appContext()
        .asyncDb.select()
        .from(userProviders)
        .where(eq(userProviders.id, target));
      if (!row) throw new Error('The copy needs the recipient storage');
      const registry = new storageRegistry.StorageProviderRegistry(appContext().asyncDb);
      spies.push(
        spyOn(storageRegistry, 'getStorageProviderRegistry').mockReturnValue(registry),
        spyOn(registry, 'getDefaultProvider').mockResolvedValue({
          provider: destination,
          providerId: target,
          folderPath: 'VROOM',
        }),
        spyOn(registry, 'getProvidersByDomain').mockResolvedValue([row]),
        spyOn(registry, 'getProvider').mockResolvedValue(source),
        spyOn(registry, 'createProviderInstance').mockResolvedValue(destination),
        spyOn(registry, 'resolveProviderFolderPath').mockResolvedValue('VROOM')
      );
      return destination;
    }

    function repointAcknowledgementLost(commits: boolean): {
      pid: Promise<number>;
      release: () => void;
      settled: () => Promise<unknown>;
    } {
      const db = appContext().asyncDb;
      const realTransaction = db.transaction.bind(db);
      const reached = Promise.withResolvers<number>();
      const gate = Promise.withResolvers<void>();
      let settled: Promise<unknown> = Promise.resolve();
      spies.push(
        spyOn(db, 'transaction').mockImplementationOnce((async (
          run: Parameters<typeof db.transaction>[0],
          config?: Parameters<typeof db.transaction>[1]
        ) => {
          settled = realTransaction(async (tx) => {
            const outcome = await run(tx);
            const [row] = await rawAll<{ pid: number }>(tx, sql`select pg_backend_pid() as pid`);
            reached.resolve(row?.pid ?? -1);
            await gate.promise;
            if (!commits) throw new Error('Connection terminated');
            return outcome;
          }, config).catch(() => undefined);
          await reached.promise;
          throw new Error('Connection terminated');
        }) as typeof db.transaction),
        { mockRestore: () => gate.resolve() }
      );
      return { pid: reached.promise, release: () => gate.resolve(), settled: () => settled };
    }

    test.each([
      ['commits, keeps the upload the recipient now reads', true],
      ['rolls back, then removes the upload and leaves the ref', false],
    ])(
      'a repoint whose acknowledgement is lost while it still holds its locks makes the re-read wait until it %s',
      async (_, commits) => {
        const leaving = await account('member');
        const other = await account('member');
        await withPreferences(leaving, other);
        const provider = await storageOf(leaving);
        const target = await storageOf(other);
        const photo = await photoAtLeavingStorage(other, provider);
        await dueNow(leaving);
        const { request } = await repointOf(leaving, other, photo, target);
        const destination = await copiesIntoFakeStorage(target);
        const deletes = spyOn(destination, 'delete');
        const held = repointAcknowledgementLost(commits);

        const copy = copyLeaverPhotos(request);
        const pid = await Promise.race([held.pid, copy.then(() => -1)]);
        if (pid === -1) throw new Error('The copy finished before its repoint held its locks');
        await waiterBehind(pid, 're-read of the unconfirmed repoint');
        held.release();

        expect(await copy).toBe(0);
        await held.settled();
        const [uploaded] = await destination.list('');
        if (commits) {
          expect(deletes).not.toHaveBeenCalled();
          expect(uploaded).toBeDefined();
          expect(await refsOfPhoto(photo)).toEqual([
            { provider_id: target, storage_ref: uploaded?.key },
          ]);
          expect(
            (
              await destination.download({ providerType: 'fake', externalId: uploaded?.key ?? '' })
            ).toString()
          ).toBe('abc');
        } else {
          expect(deletes).toHaveBeenCalledTimes(1);
          expect(uploaded).toBeUndefined();
          expect(await refsOfPhoto(photo)).toEqual([
            { provider_id: provider, storage_ref: 'VROOM/a.jpg' },
          ]);
        }
      },
      TEST_TIMEOUT_MS
    );
  }
);
