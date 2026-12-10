import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { appContext } from '../../../app-context';
import { users } from '../../../db/schema';
import { countStatements, traceStatements } from '../../../db/statement-count';
import { assignServerRole, loadingResolverFor, loadResolver } from '../../../permissions/grants';
import { PERMISSION_REGISTRY } from '../../../permissions/registry';
import { DEMO_ROLE_KEY } from '../../../permissions/roles';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const cookieValue = () => ctx.cookie.split('=')[1] as string;

describe('the session check', () => {
  test('reads the session, the account and its demo role in one statement', async () => {
    const { result, statements } = await countStatements(() =>
      appContext().lucia.validateSession(cookieValue())
    );
    expect(statements).toBe(1);
    expect(result.user?.id).toBe(ctx.user.id);
    expect(result.user?.demo).toBe(false);
    expect(result.user?.disabled).toBe(false);
  });

  test('marks an account holding the server demo role', async () => {
    await assignServerRole(appContext().asyncDb, ctx.user.id, DEMO_ROLE_KEY);
    const { user } = await appContext().lucia.validateSession(cookieValue());
    expect(user?.demo).toBe(true);
  });

  test.each([
    ['a plain account', async () => {}],
    ['a demo account', () => assignServerRole(appContext().asyncDb, ctx.user.id, DEMO_ROLE_KEY)],
    [
      'a disabled account',
      () =>
        appContext()
          .asyncDb.update(users)
          .set({ disabledAt: new Date() })
          .where(eq(users.id, ctx.user.id)),
    ],
  ])('the session actor decides like the resolver actor for %s', async (_, arrange) => {
    await arrange();
    const { user } = await appContext().lucia.validateSession(cookieValue());
    if (!user) throw new Error('expected a session user');
    const account = { kind: 'account', userId: ctx.user.id } as const;
    const vars = new Map<string, unknown>([
      ['user', user],
      ['actor', { userId: user.id, disabled: user.disabled, demo: user.demo }],
    ]);
    const c = { get: (k: string) => vars.get(k), set: (k: string, v: unknown) => vars.set(k, v) };
    const { result: fromSession, statements } = await countStatements(() =>
      loadResolver(c as unknown as Context, [account])
    );
    const fresh = await countStatements(async () => {
      const resolver = await loadingResolverFor(ctx.user.id);
      await resolver.load([account]);
      return resolver;
    });
    const fromQuery = fresh.result;
    expect(statements).toBe(fresh.statements - 1);
    expect(fromSession.rulesFor(account)).toEqual(fromQuery.rulesFor(account));
    for (const { id: permission } of PERMISSION_REGISTRY.list) {
      expect(fromSession.can(permission, account)).toEqual(fromQuery.can(permission, account));
    }
  });

  test('an actor stored for a different account is never used; the account is read fresh', async () => {
    const { user } = await appContext().lucia.validateSession(cookieValue());
    if (!user) throw new Error('expected a session user');
    const account = { kind: 'account', userId: ctx.user.id } as const;
    const vars = new Map<string, unknown>([
      ['user', user],
      ['actor', { userId: `${user.id}-other`, disabled: true, demo: true }],
    ]);
    const c = { get: (k: string) => vars.get(k), set: (k: string, v: unknown) => vars.set(k, v) };
    const { result: resolver, statements } = await countStatements(() =>
      loadResolver(c as unknown as Context, [account])
    );
    const fresh = await countStatements(async () => {
      const own = await loadingResolverFor(ctx.user.id);
      await own.load([account]);
      return own;
    });
    expect(statements).toBe(fresh.statements);
    expect(resolver.rulesFor(account).length).toBeGreaterThan(0);
    expect(resolver.rulesFor(account)).toEqual(fresh.result.rulesFor(account));
    for (const { id: permission } of PERMISSION_REGISTRY.list) {
      expect(resolver.can(permission, account)).toEqual(fresh.result.can(permission, account));
    }
  });

  test('a signed-in request loads its permissions without reading the account again', async () => {
    const { result, live } = await traceStatements(async () => {
      const res = await ctx.authed('GET', '/api/v1/vehicles');
      await res.arrayBuffer();
      return res.status;
    });
    expect(result).toBe(200);
    expect(live.sent.some((text) => /exists \(select 1 from "role_assignments"/i.test(text))).toBe(
      true
    );
    const actorReads = live.sent.filter((text) =>
      /from "users" left join "role_assignments"/i.test(text)
    );
    expect(actorReads).toEqual([]);
  });
});
