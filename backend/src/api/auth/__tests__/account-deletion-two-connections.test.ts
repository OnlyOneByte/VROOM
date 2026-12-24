import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import {
  type AppContext,
  appContext,
  createPostgresAppContext,
  installAppContext,
} from '../../../app-context';
import { openAsyncPostgres } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  photoHandOvers,
  photoRefs,
  photos,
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
import { scheduleDeletion } from '../deletion';
import { purgeAccount } from '../deletion-purge';
import { storedSessionId } from '../session-id';
import { confirmSignIn } from '../sign-in-confirm';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const WAIT_LIMIT_MS = 10_000;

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

    test(
      'a sign-in confirmed while the purge waits cancels it, keeps a usable session and writes no deletion audit',
      async () => {
        const userId = await account('member');
        const accountId = await linkGithub(userId);
        const session = await appContext().lucia.createSession(userId, {});
        await dueNow(userId);
        await holder.unsafe('begin');
        await holder.unsafe('select id from users where id = $1 for no key update', [userId]);
        const signIn = confirmSignIn(userId, 'github', accountId, storedSessionId(session.id));
        expect(await waitingOnLocks(1)).toBe(true);
        const purge = purgeAccount(userId);
        expect(await waitingOnLocks(2)).toBe(true);
        await holder.unsafe('commit');
        expect(await signIn).toBe(true);
        expect(await purge).toBe('not_due');
        const { user } = await appContext().lucia.validateSession(session.id);
        expect(user?.id).toBe(userId);
        expect(await dueAt(userId)).toBeNull();
        expect(await deletedAudits(userId)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a sign-in behind a purge that waits on a storage disconnect confirms no session',
      async () => {
        const userId = await account('member');
        const accountId = await linkGithub(userId);
        const storage = `${userId}-storage`;
        await appContext().asyncDb.insert(userProviders).values({
          id: storage,
          userId,
          domain: 'storage',
          providerType: 's3',
          displayName: 'Bucket',
          credentials: '',
        });
        const sessionId = await signedIn(userId);
        await dueNow(userId);
        await holder.unsafe('begin');
        await holder.unsafe('select id from user_providers where id = $1 for update', [storage]);
        const purge = purgeAccount(userId);
        expect(await waitingOnLocks(1)).toBe(true);
        const signIn = confirmSignIn(userId, 'github', accountId, sessionId);
        expect(await waitingOnLocks(2)).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('purged');
        expect(await signIn).toBe(false);
        expect(await rowsOf('select id from sessions where user_id = $1', [userId])).toEqual([]);
        expect((await deletedAudits(userId)).length).toBe(1);
      },
      TEST_TIMEOUT_MS
    );

    interface HandOver {
      from: string;
      to: string;
      reader: string;
      car: string;
      provider: string;
      photo: string;
    }

    async function handedOverPhoto(reader: 'recipient' | 'later owner'): Promise<HandOver> {
      const from = await account('member');
      const to = await account('member');
      const later = await account('member');
      const owner = reader === 'recipient' ? to : later;
      const car = await seedCarOf(owner);
      const provider = `${from}-storage`;
      const photo = `${from}-photo`;
      const db = appContext().asyncDb;
      await db.insert(userProviders).values({
        id: provider,
        userId: from,
        domain: 'storage',
        providerType: 's3',
        displayName: 'Bucket',
        credentials: '',
        status: 'active',
      });
      await db.insert(photos).values({
        id: photo,
        userId: owner,
        entityType: 'vehicle',
        entityId: car,
        fileName: 'a.jpg',
        mimeType: 'image/jpeg',
        fileSize: 3,
      });
      await db.insert(photoRefs).values({
        id: `${photo}-ref`,
        photoId: photo,
        providerId: provider,
        storageRef: 'VROOM/a.jpg',
        status: 'active',
      });
      await db.insert(vehicleTransfers).values({
        id: `${from}-transfer`,
        vehicleId: car,
        vehicleName: 'Up',
        fromUserId: from,
        toUserId: to,
        status: 'accepted',
        copyPhotos: true,
        expiresAt: new Date(Date.now() + 86_400_000),
      });
      await db.insert(photoHandOvers).values({
        refId: `${photo}-ref`,
        transferId: `${from}-transfer`,
        createdAt: new Date(Date.now() - 8 * 86_400_000),
      });
      await dueNow(from);
      return { from, to, reader: owner, car, provider, photo };
    }

    test(
      'a disconnect that removes a live hand-over source holds the purge, which then sees it gone',
      async () => {
        const h = await handedOverPhoto('recipient');
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from user_preferences where user_id = $1 for no key update', [
          h.from,
        ]);
        await holder.unsafe('select id from user_providers where id = $1 for update', [h.provider]);
        await holder.unsafe('delete from photo_refs where provider_id = $1', [h.provider]);
        await holder.unsafe('delete from user_providers where id = $1', [h.provider]);
        const purge = purgeAccount(h.from);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('purged');
        expect((await deletedAudits(h.from)).length).toBe(1);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a hand-over the purge waits on while it is still read blocks the purge once the wait ends',
      async () => {
        const h = await handedOverPhoto('recipient');
        await holder.unsafe('begin');
        await holder.unsafe('select id from user_providers where id = $1 for update', [h.provider]);
        const purge = purgeAccount(h.from);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('handing_over');
        expect(await rowsOf('select id from photo_refs where photo_id = $1', [h.photo])).toEqual([
          { id: `${h.photo}-ref` },
        ]);
        expect(await deletedAudits(h.from)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a car handed back to the recipient while the purge waits keeps the source it reads from',
      async () => {
        const h = await handedOverPhoto('later owner');
        await holder.unsafe('begin');
        await holder.unsafe('update vehicles set user_id = $1 where id = $2', [h.to, h.car]);
        await holder.unsafe('update photos set user_id = $1 where id = $2', [h.to, h.photo]);
        const purge = purgeAccount(h.from);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('handing_over');
        expect(await rowsOf('select id from user_providers where id = $1', [h.provider])).toEqual([
          { id: h.provider },
        ]);
        expect(await rowsOf('select id from photo_refs where photo_id = $1', [h.photo])).toEqual([
          { id: `${h.photo}-ref` },
        ]);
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
      "an editor's expense saved while the purge waits is not aborted, and the purge stays blocked",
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
        const purge = purgeAccount(owner);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe(
          "insert into expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount) values ($1, $2, $3, $4, 'fuel', $5, 4200)",
          [`${owner}-expense`, car, owner, editor, nowSecond()]
        );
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
      'an expired invite renewed while the purge waits on the car keeps the request blocked',
      async () => {
        const owner = await account('member');
        const invitee = await account('member');
        const car = await seedCarOf(owner);
        const share = `${owner}-invite`;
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
        await dueNow(owner);
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from vehicles where id = $1 for key share', [car]);
        await holder.unsafe('select 1 from vehicle_shares where id = $1 for no key update', [
          share,
        ]);
        await holder.unsafe('update vehicle_shares set expires_at = $1 where id = $2', [
          nowSecond() + 604_800,
          share,
        ]);
        const purge = purgeAccount(owner);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe(
          "insert into share_notifications (id, user_id, vehicle_id, kind, vehicle_name, person_id, level, created_at) values ($1, $2, $3, 'invited', 'Up', $4, 'viewer', $5)",
          [`${owner}-invited`, invitee, car, owner, Date.now()]
        );
        await holder.unsafe('commit');
        expect(await purge).toBe('shared');
        expect(await rowsOf('select id from vehicles where id = $1', [car])).toEqual([{ id: car }]);
        expect(await dueAt(owner)).not.toBeNull();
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
  }
);
