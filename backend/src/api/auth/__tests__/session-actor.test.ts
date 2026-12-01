import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { countStatements, traceStatements } from '../../../db/statement-count';
import { assignServerRole } from '../../../permissions/grants';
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
