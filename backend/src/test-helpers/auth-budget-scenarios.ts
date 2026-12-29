import { expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { sessionHandleOf, storedSessionId } from '../api/auth/session-id';
import { SESSION_COOKIE_NAME } from '../api/auth/session-store';
import { appContext } from '../app-context';
import { CONFIG } from '../config';
import { sessions, userProviders, users } from '../db/schema';
import type { TestApp } from './http-client';
import { createInvitee, type Invitee } from './invitee';
import type { SweepCall } from './route-bodies';

export interface PreparedCall {
  path?: string;
  call: SweepCall;
  cookie?: string;
  ready?: () => Promise<void>;
  check?: (res: Response) => Promise<void>;
}

const RENAMED = 'Budget renamed';

const storedIdOf = (user: Invitee) =>
  storedSessionId(user.cookie.slice(`${SESSION_COOKIE_NAME}=`.length));

async function sessionsOf(userId: string): Promise<string[]> {
  const rows = await appContext()
    .asyncDb.select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.userId, userId));
  return rows.map((row) => row.id);
}

async function expiresAtOf(storedId: string): Promise<number> {
  const [row] = await appContext()
    .asyncDb.select({ expiresAt: sessions.expiresAt })
    .from(sessions)
    .where(eq(sessions.id, storedId));
  return Number(row?.expiresAt);
}

async function withTwoSessions(ctx: TestApp, idPrefix: string) {
  const user = await createInvitee(ctx, idPrefix);
  const other = await appContext().sessions.create(user.id, { signInMethod: 'github' });
  const otherStored = storedSessionId(other.id);
  expect((await sessionsOf(user.id)).sort()).toEqual([storedIdOf(user), otherStored].sort());
  return { user, otherStored };
}

async function linkSignIn(userId: string, providerType: string): Promise<string> {
  const [row] = await appContext()
    .asyncDb.insert(userProviders)
    .values({
      userId,
      domain: 'auth',
      providerType,
      providerAccountId: `${userId}-${providerType}`,
      displayName: providerType,
      credentials: '',
    })
    .returning({ id: userProviders.id });
  return row?.id as string;
}

async function signInMethodsOf(userId: string): Promise<string[]> {
  const rows = await appContext()
    .asyncDb.select({ id: userProviders.id })
    .from(userProviders)
    .where(eq(userProviders.userId, userId));
  return rows.map((row) => row.id);
}

async function oneSessionLogout(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-logout');
  expect(await sessionsOf(user.id)).toEqual([storedIdOf(user)]);
  const check = async (res: Response) => {
    expect(res.status).toBe(200);
    expect(await sessionsOf(user.id)).toEqual([]);
  };
  return { path: '/api/v1/auth/logout', call: {}, cookie: user.cookie, check };
}

async function sessionDueForRefresh(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-refresh');
  const storedId = storedIdOf(user);
  const dueAt = Math.floor((Date.now() + CONFIG.auth.sessionDuration / 4) / 1000);
  const ready = async () => {
    await appContext()
      .asyncDb.update(sessions)
      .set({ expiresAt: dueAt })
      .where(eq(sessions.id, storedId));
  };
  const check = async (res: Response) => {
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie') ?? '').toContain(SESSION_COOKIE_NAME);
    expect(await expiresAtOf(storedId)).toBeGreaterThan(dueAt);
  };
  return { path: '/api/v1/auth/refresh', call: {}, cookie: user.cookie, ready, check };
}

async function displayNameChange(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-rename');
  const check = async (res: Response) => {
    expect(res.status).toBe(200);
    const [row] = await appContext()
      .asyncDb.select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, user.id));
    expect(row?.displayName).toBe(RENAMED);
  };
  return {
    path: '/api/v1/auth/me',
    call: { body: { displayName: RENAMED } },
    cookie: user.cookie,
    check,
  };
}

async function endOtherSession(ctx: TestApp): Promise<PreparedCall> {
  const { user, otherStored } = await withTwoSessions(ctx, 'budget-end-session');
  const check = async (res: Response) => {
    expect(res.status).toBe(204);
    expect(await sessionsOf(user.id)).toEqual([storedIdOf(user)]);
  };
  return {
    path: `/api/v1/auth/sessions/${sessionHandleOf(otherStored)}`,
    call: {},
    cookie: user.cookie,
    check,
  };
}

async function endOtherSessions(ctx: TestApp): Promise<PreparedCall> {
  const { user } = await withTwoSessions(ctx, 'budget-end-sessions');
  const check = async (res: Response) => {
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { ended: number } }).data.ended).toBe(1);
    expect(await sessionsOf(user.id)).toEqual([storedIdOf(user)]);
  };
  return { path: '/api/v1/auth/sessions', call: {}, cookie: user.cookie, check };
}

async function unlinkOneOfTwo(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-unlink');
  const kept = await linkSignIn(user.id, 'google');
  const unlinked = await linkSignIn(user.id, 'github');
  const check = async (res: Response) => {
    expect(res.status).toBe(204);
    expect(await signInMethodsOf(user.id)).toEqual([kept]);
  };
  return { path: `/api/v1/auth/accounts/${unlinked}`, call: {}, cookie: user.cookie, check };
}

export const AUTH_WRITE_SCENARIOS: Record<string, (ctx: TestApp) => Promise<PreparedCall>> = {
  'POST /api/v1/auth/logout': oneSessionLogout,
  'POST /api/v1/auth/refresh': sessionDueForRefresh,
  'PATCH /api/v1/auth/me': displayNameChange,
  'DELETE /api/v1/auth/sessions/:id': endOtherSession,
  'DELETE /api/v1/auth/sessions': endOtherSessions,
  'DELETE /api/v1/auth/accounts/:id': unlinkOneOfTwo,
};
