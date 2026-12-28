import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { sessions, userProviders, users } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { failWrites } from '../../../test-helpers/fail-writes';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { DEMO_USER_ID } from '../demo';
import { STORED_SESSION_PREFIX, storedSessionId } from '../session-id';
import { SESSION_COOKIE_NAME } from '../session-store';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface SessionView {
  id: string;
  current: boolean;
  createdAt: number | null;
  lastSeenAt: number | null;
  device: string | null;
  network: string | null;
  signInMethod: string | null;
}

const cookieFor = (sessionId: string) => `${SESSION_COOKIE_NAME}=${sessionId}`;
const currentId = () => ctx.cookie.split('=')[1] as string;

function send(cookie: string, method: string, path: string): Promise<Response> {
  return Promise.resolve(
    ctx.app.request(path, { method, headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' } })
  );
}

async function signInAgain(
  userId: string,
  signInMethod: string,
  details: Partial<SessionView> = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const session = await appContext().sessions.create(userId, {
    createdAt: now - 3600,
    lastSeenAt: now - 600,
    device: 'Safari on iOS',
    network: '198.51.100.0/24',
    signInMethod,
    ...details,
  });
  return session.id;
}

async function addUser(id: string): Promise<void> {
  await appContext()
    .asyncDb.insert(users)
    .values({ id, email: `${id}@example.com`, displayName: id });
  await assignServerRole(appContext().asyncDb, id, 'member');
}

async function linkSignIn(userId: string, providerType: string, accountId: string) {
  const [row] = await appContext()
    .asyncDb.insert(userProviders)
    .values({
      userId,
      domain: 'auth',
      providerType,
      providerAccountId: accountId,
      displayName: providerType,
      credentials: '',
    })
    .returning({ id: userProviders.id });
  return row?.id as string;
}

async function list(cookie = ctx.cookie): Promise<{ res: Response; data: SessionView[] }> {
  const res = await send(cookie, 'GET', '/api/v1/auth/sessions');
  const body = (await res.clone().json()) as { data?: SessionView[] };
  return { res, data: body.data ?? [] };
}

const works = async (sessionId: string) =>
  (await send(cookieFor(sessionId), 'GET', '/api/v1/auth/me')).status;

describe('GET /auth/sessions', () => {
  test('lists only the caller’s sessions, marks this one, and never returns a token or its stored form', async () => {
    const other = await signInAgain(ctx.user.id, 'github');
    await addUser('someone-else');
    const theirs = await signInAgain('someone-else', 'google');

    const { res, data } = await list();
    expect(res.status).toBe(200);
    expect(data).toHaveLength(2);
    expect(data.filter((s) => s.current)).toHaveLength(1);
    const elsewhere = data.find((s) => !s.current);
    expect(elsewhere).toMatchObject({
      device: 'Safari on iOS',
      network: '198.51.100.0/24',
      signInMethod: 'github',
    });

    const text = await res.text();
    for (const secret of [currentId(), other, theirs, storedSessionId(currentId())]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain(STORED_SESSION_PREFIX);
    for (const s of data) expect(s.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const stored = (await appContext().asyncDb.select({ id: sessions.id }).from(sessions)).map(
      (row) => row.id
    );
    for (const s of data) {
      for (const id of stored) {
        expect(id).not.toContain(s.id);
        expect(id.slice(STORED_SESSION_PREFIX.length)).not.toContain(s.id.slice(0, 8));
      }
    }
    expect(Object.keys(data[0] ?? {}).sort()).toEqual(
      [
        'createdAt',
        'current',
        'device',
        'id',
        'installedApp',
        'lastSeenAt',
        'network',
        'signInMethod',
      ].sort()
    );
  });

  test('a signed-out request is refused', async () => {
    expect((await ctx.anon('GET', '/api/v1/auth/sessions')).status).toBe(401);
  });
});

describe('DELETE /auth/sessions/:id', () => {
  test('ends another of the caller’s sessions at once, and this one keeps working', async () => {
    const other = await signInAgain(ctx.user.id, 'github');
    const target = (await list()).data.find((s) => !s.current) as SessionView;

    expect((await send(ctx.cookie, 'DELETE', `/api/v1/auth/sessions/${target.id}`)).status).toBe(
      204
    );
    expect(await works(other)).toBe(401);
    expect(await works(currentId())).toBe(200);
  });

  test('another user’s session id is not found, and their session stays signed in', async () => {
    await addUser('someone-else');
    const theirs = await signInAgain('someone-else', 'google');
    const theirId = (await list(cookieFor(theirs))).data[0]?.id as string;

    expect((await send(ctx.cookie, 'DELETE', `/api/v1/auth/sessions/${theirId}`)).status).toBe(404);
    expect(await works(theirs)).toBe(200);
  });

  test('an unknown id and a raw or stored session value are not found', async () => {
    const other = await signInAgain(ctx.user.id, 'github');
    for (const id of ['nope', other, encodeURIComponent(storedSessionId(other))]) {
      expect((await send(ctx.cookie, 'DELETE', `/api/v1/auth/sessions/${id}`)).status).toBe(404);
    }
    expect(await works(other)).toBe(200);
  });

  test('ending this session signs this browser out', async () => {
    const mine = (await list()).data.find((s) => s.current) as SessionView;
    const res = await send(ctx.cookie, 'DELETE', `/api/v1/auth/sessions/${mine.id}`);
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie') ?? '').toContain(`${SESSION_COOKIE_NAME}=;`);
    expect(await works(currentId())).toBe(401);
  });
});

describe('DELETE /auth/sessions (sign out everywhere else)', () => {
  test('ends every other session of the caller, keeps this one, and leaves other users alone', async () => {
    const a = await signInAgain(ctx.user.id, 'github');
    const b = await signInAgain(ctx.user.id, 'google');
    await addUser('someone-else');
    const theirs = await signInAgain('someone-else', 'google');

    const res = await send(ctx.cookie, 'DELETE', '/api/v1/auth/sessions');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { ended: number } }).data.ended).toBe(2);

    expect(await works(a)).toBe(401);
    expect(await works(b)).toBe(401);
    expect(await works(currentId())).toBe(200);
    expect(await works(theirs)).toBe(200);
    expect((await list()).data.map((s) => s.current)).toEqual([true]);
  });
});

describe('unlinking a sign-in method', () => {
  test('ends the sessions that method started, keeps this one and other methods’ sessions', async () => {
    const githubLink = await linkSignIn(ctx.user.id, 'github', 'gh-1');
    await linkSignIn(ctx.user.id, 'google', 'g-1');
    const viaGithub = await signInAgain(ctx.user.id, 'github');
    const viaGoogle = await signInAgain(ctx.user.id, 'google');

    expect((await send(ctx.cookie, 'DELETE', `/api/v1/auth/accounts/${githubLink}`)).status).toBe(
      204
    );
    expect(await works(viaGithub)).toBe(401);
    expect(await works(viaGoogle)).toBe(200);
    expect(await works(currentId())).toBe(200);
  });

  test('unlinking the method this browser signed in with keeps this browser signed in', async () => {
    const githubLink = await linkSignIn(ctx.user.id, 'github', 'gh-1');
    await linkSignIn(ctx.user.id, 'google', 'g-1');
    const here = await signInAgain(ctx.user.id, 'github');
    const elsewhere = await signInAgain(ctx.user.id, 'github');

    expect(
      (await send(cookieFor(here), 'DELETE', `/api/v1/auth/accounts/${githubLink}`)).status
    ).toBe(204);
    expect(await works(here)).toBe(200);
    expect(await works(elsewhere)).toBe(401);
  });

  test('ends that method’s sessions even while another account of the same method stays linked', async () => {
    const first = await linkSignIn(ctx.user.id, 'github', 'gh-1');
    await linkSignIn(ctx.user.id, 'github', 'gh-2');
    const viaGithub = await signInAgain(ctx.user.id, 'github');

    expect((await send(ctx.cookie, 'DELETE', `/api/v1/auth/accounts/${first}`)).status).toBe(204);
    expect(await works(viaGithub)).toBe(401);
    expect(await works(currentId())).toBe(200);
  });

  test('ends sessions with no recorded method too, since they could have come from it', async () => {
    const githubLink = await linkSignIn(ctx.user.id, 'github', 'gh-1');
    await linkSignIn(ctx.user.id, 'google', 'g-1');
    const unknown = await signInAgain(ctx.user.id, 'github', { signInMethod: null });

    expect((await send(ctx.cookie, 'DELETE', `/api/v1/auth/accounts/${githubLink}`)).status).toBe(
      204
    );
    expect(await works(unknown)).toBe(401);
  });

  test('never touches another person’s sessions', async () => {
    const githubLink = await linkSignIn(ctx.user.id, 'github', 'gh-1');
    await linkSignIn(ctx.user.id, 'google', 'g-1');
    await addUser('someone-else');
    const theirGithub = await signInAgain('someone-else', 'github');
    const theirUnknown = await signInAgain('someone-else', 'github', { signInMethod: null });

    expect((await send(ctx.cookie, 'DELETE', `/api/v1/auth/accounts/${githubLink}`)).status).toBe(
      204
    );
    expect(await works(theirGithub)).toBe(200);
    expect(await works(theirUnknown)).toBe(200);
  });

  test('a failed unlink ends no sessions, because both happen together', async () => {
    const githubLink = await linkSignIn(ctx.user.id, 'github', 'gh-1');
    await linkSignIn(ctx.user.id, 'google', 'g-1');
    const viaGithub = await signInAgain(ctx.user.id, 'github');
    const restore = await failWrites(ctx.sql, {
      name: 'block_unlink',
      table: 'user_providers',
      event: 'DELETE',
      message: 'blocked for the test',
    });
    try {
      const res = await send(ctx.cookie, 'DELETE', `/api/v1/auth/accounts/${githubLink}`);
      expect(res.status).toBeGreaterThanOrEqual(500);
    } finally {
      await restore();
    }
    expect(await works(viaGithub)).toBe(200);
  });
});

describe('in the demo garage', () => {
  test('listing, ending one and signing out the others are all refused, so visitors never touch each other', async () => {
    await appContext()
      .asyncDb.insert(users)
      .values({ id: DEMO_USER_ID, email: 'demo@example.com', displayName: 'Demo' })
      .onConflictDoNothing();
    await assignServerRole(appContext().asyncDb, DEMO_USER_ID, 'demo');
    const visitor = await signInAgain(DEMO_USER_ID, 'demo');
    const another = await signInAgain(DEMO_USER_ID, 'demo');

    const cookie = cookieFor(visitor);
    expect((await send(cookie, 'GET', '/api/v1/auth/sessions')).status).toBe(403);
    expect((await send(cookie, 'DELETE', '/api/v1/auth/sessions')).status).toBe(403);
    expect((await send(cookie, 'DELETE', '/api/v1/auth/sessions/anything')).status).toBe(403);
    expect(await works(another)).toBe(200);
    expect(
      await appContext().asyncDb.select().from(sessions).where(eq(sessions.userId, DEMO_USER_ID))
    ).toHaveLength(2);
  });
});
