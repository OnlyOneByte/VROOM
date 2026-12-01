import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import { auditEvents } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { forgetSetupDone } from '../store';

let ctx: TestApp;
const signup = CONFIG.signup as { mode: string | undefined };
let savedMode: string | undefined;

beforeEach(async () => {
  ctx = await createTestApp();
  savedMode = signup.mode;
  await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
  await ctx.sql.run('UPDATE server_settings SET setup_completed_at = NULL');
  forgetSetupDone();
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  signup.mode = savedMode;
  ctx.close();
});

async function setupPendingFor(request: TestApp['authed']): Promise<boolean> {
  const res = await request('GET', '/api/v1/auth/me');
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<{ setupPending: boolean }>>(res)).data.setupPending;
}

const setupRows = () =>
  appContext()
    .asyncDb.select()
    .from(auditEvents)
    .where(eq(auditEvents.action, 'server.setup_completed'));

describe('the first-run setup', () => {
  test('once setup is known to be done, /auth/me reads it no more', async () => {
    await ctx.sql.run('UPDATE server_settings SET setup_completed_at = 1');
    expect(await setupPendingFor(ctx.authed)).toBe(false);
    await ctx.sql.run('UPDATE server_settings SET setup_completed_at = NULL');
    expect(await setupPendingFor(ctx.authed)).toBe(false);
  });


  test('the first admin is asked once, and their choice sets who can join', async () => {
    expect(await setupPendingFor(ctx.authed)).toBe(true);

    const res = await ctx.authed('POST', '/api/v1/admin/setup', { mode: 'approval' });
    expect(res.status).toBe(200);
    expect((await json<DataEnvelope<{ mode: string }>>(res)).data.mode).toBe('approval');

    expect(await setupPendingFor(ctx.authed)).toBe(false);
    const signupRes = await ctx.authed('GET', '/api/v1/admin/signup');
    expect((await json<DataEnvelope<{ mode: string }>>(signupRes)).data.mode).toBe('approval');
    const [row] = await setupRows();
    expect(row).toMatchObject({ actorUserId: ctx.user.id, targetType: 'server' });
    expect(JSON.parse(row?.details ?? '{}')).toEqual({ mode: 'approval' });

    expect((await ctx.authed('POST', '/api/v1/admin/setup', { mode: 'open' })).status).toBe(409);
    expect(await setupRows()).toHaveLength(1);
  });

  test('someone who cannot manage sign-up is never asked and cannot finish it', async () => {
    const member = await createInvitee(ctx, 'setup-member');

    expect(await setupPendingFor(member.request)).toBe(false);
    expect((await member.request('POST', '/api/v1/admin/setup', { mode: 'open' })).status).toBe(
      403
    );
    expect(await setupPendingFor(ctx.authed)).toBe(true);
  });

  test('a sign-up mode set on the server is kept, and setup still finishes', async () => {
    signup.mode = 'closed';

    const res = await ctx.authed('POST', '/api/v1/admin/setup', { mode: 'open' });

    expect(res.status).toBe(200);
    expect((await json<DataEnvelope<{ mode: string }>>(res)).data.mode).toBe('closed');
    expect(await setupPendingFor(ctx.authed)).toBe(false);
  });

  test('two setup requests at once finish it only once', async () => {
    const statuses = await Promise.all([
      ctx.authed('POST', '/api/v1/admin/setup', { mode: 'open' }),
      ctx.authed('POST', '/api/v1/admin/setup', { mode: 'closed' }),
    ]);
    expect(statuses.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(await setupRows()).toHaveLength(1);
  });

  test('an unknown mode is refused', async () => {
    expect((await ctx.authed('POST', '/api/v1/admin/setup', { mode: 'everyone' })).status).toBe(
      400
    );
    expect(await setupPendingFor(ctx.authed)).toBe(true);
  });
});
