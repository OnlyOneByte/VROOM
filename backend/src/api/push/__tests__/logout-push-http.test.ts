import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';

let ctx: TestApp;
let asB: RequestFn;
let bId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  const b = await createInvitee(ctx, 'logout-push-b', 'B');
  bId = b.id;
  asB = b.request;
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const DEVICE = 'https://fcm.googleapis.com/fcm/send/shared-device';
const OTHER_DEVICE = 'https://fcm.googleapis.com/fcm/send/other-device';

function subscribe(request: RequestFn, endpoint: string) {
  return request('POST', '/api/v1/push/subscribe', {
    endpoint,
    keys: { p256dh: 'BPp256dhKey', auth: 'authSecret' },
  });
}

const endpointsOf = async (userId: string) =>
  (await repos().pushSubscriptions.findByUser(userId)).map((s) => s.endpoint).sort();

describe('POST /api/v1/auth/logout with a push endpoint', () => {
  test("removes only the signed-out account's subscription for that endpoint", async () => {
    await subscribe(ctx.authed, DEVICE);
    await subscribe(ctx.authed, OTHER_DEVICE);
    await subscribe(asB, DEVICE);

    const res = await ctx.authed('POST', '/api/v1/auth/logout', { pushEndpoint: DEVICE });

    expect(res.status).toBe(200);
    expect(await endpointsOf(ctx.user.id)).toEqual([OTHER_DEVICE]);
    expect(await endpointsOf(bId)).toEqual([DEVICE]);
  });

  test('without a valid session it removes nothing', async () => {
    await subscribe(asB, DEVICE);

    const res = await ctx.anon('POST', '/api/v1/auth/logout', { pushEndpoint: DEVICE });

    expect(res.status).toBe(200);
    expect(await endpointsOf(bId)).toEqual([DEVICE]);
  });

  test('still signs out with no body, a malformed endpoint or an unknown one', async () => {
    await subscribe(ctx.authed, DEVICE);
    for (const body of [undefined, { pushEndpoint: 42 }, { pushEndpoint: OTHER_DEVICE }]) {
      expect((await ctx.authed('POST', '/api/v1/auth/logout', body)).status).toBe(200);
    }
    expect(await endpointsOf(ctx.user.id)).toEqual([DEVICE]);
    expect((await ctx.authed('GET', '/api/v1/auth/me')).status).toBe(401);
  });
});
