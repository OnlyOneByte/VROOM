import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import { CONFIG } from '../../../config';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import {
  notifyUser,
  type PushResult,
  type PushSender,
  setPushSenderForTest,
} from '../push-service';

let ctx: TestApp;
let userA: string;
let userB: string;
let bCounter = 0;

function scriptedSender(
  byEndpoint: Record<string, PushResult> = {}
): PushSender & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async send(sub) {
      calls.push(sub.endpoint);
      return byEndpoint[sub.endpoint] ?? { kind: 'ok' };
    },
  };
}

beforeEach(async () => {
  ctx = await createTestApp();
  userA = ctx.user.id;
  const db = (await import('../../../app-context')).appContext().asyncDb;
  const schema = await import('../../../db/schema');
  userB = `push-svc-b-${++bCounter}`;
  await db
    .insert(schema.users)
    .values({ id: userB, email: `svcb-${bCounter}@t.com`, displayName: 'B' });
}, SETUP_TIMEOUT_MS);

const pushLimits = CONFIG.validation.push as { sendTimeoutMs: number; maxConcurrentSends: number };
const limitsWere = { ...pushLimits };

afterEach(() => {
  Object.assign(pushLimits, limitsWere);
  setPushSenderForTest(null);
  ctx.close();
});

const PAYLOAD = { title: 'Oil change due', body: 'Due now', tag: 'rem-1', url: '/reminders' };

async function sub(userId: string, endpoint: string): Promise<void> {
  await repos().pushSubscriptions.upsertByEndpoint(userId, { endpoint, p256dh: 'k', auth: 'a' });
}

describe('notifyUser lifecycle', () => {
  test('ok → markSuccess, the subscription survives', async () => {
    await sub(userA, 'ep-ok');
    setPushSenderForTest(scriptedSender());

    const summary = await notifyUser(userA, PAYLOAD);
    expect(summary).toEqual({ sent: 1, pruned: 0, failed: 0 });

    const rows = await repos().pushSubscriptions.findByUser(userA);
    expect(rows).toHaveLength(1);
    expect(rows[0].failureCount).toBe(0);
    expect(rows[0].lastSuccessAt).toBeInstanceOf(Date);
  });

  test('gone → prune (the 404/410 endpoint is removed)', async () => {
    await sub(userA, 'ep-gone');
    setPushSenderForTest(scriptedSender({ 'ep-gone': { kind: 'gone' } }));

    const summary = await notifyUser(userA, PAYLOAD);
    expect(summary).toEqual({ sent: 0, pruned: 1, failed: 0 });
    expect(await repos().pushSubscriptions.findByUser(userA)).toHaveLength(0);
  });

  test('transientError increments the streak but does NOT prune before the cap', async () => {
    await sub(userA, 'ep-flaky');
    setPushSenderForTest(scriptedSender({ 'ep-flaky': { kind: 'transientError' } }));

    await notifyUser(userA, PAYLOAD);
    const rows = await repos().pushSubscriptions.findByUser(userA);
    expect(rows).toHaveLength(1);
    expect(rows[0].failureCount).toBe(1);
  });

  test('a persistently-transient endpoint is reaped once the streak hits the cap', async () => {
    await sub(userA, 'ep-dead');
    setPushSenderForTest(scriptedSender({ 'ep-dead': { kind: 'transientError' } }));

    const cap = 5;
    for (let i = 0; i < cap; i++) await notifyUser(userA, PAYLOAD);
    expect(await repos().pushSubscriptions.findByUser(userA)).toHaveLength(0);
  });

  test('fans out over many devices; the summary counts each outcome', async () => {
    await sub(userA, 'ep-ok');
    await sub(userA, 'ep-gone');
    await sub(userA, 'ep-flaky');
    const sender = scriptedSender({
      'ep-gone': { kind: 'gone' },
      'ep-flaky': { kind: 'transientError' },
    });
    setPushSenderForTest(sender);

    const summary = await notifyUser(userA, PAYLOAD);
    expect(sender.calls.sort()).toEqual(['ep-flaky', 'ep-gone', 'ep-ok']);
    expect(summary).toEqual({ sent: 1, pruned: 1, failed: 1 });
  });

  test('several payloads go to every live device in order, and a pruned device gets no more', async () => {
    await sub(userA, 'ep-ok');
    await sub(userA, 'ep-gone');
    const sender = scriptedSender({ 'ep-gone': { kind: 'gone' } });
    setPushSenderForTest(sender);

    const summary = await notifyUser(userA, PAYLOAD, { ...PAYLOAD, body: 'Second' });
    expect(sender.calls.sort()).toEqual(['ep-gone', 'ep-ok', 'ep-ok']);
    expect(summary).toEqual({ sent: 2, pruned: 1, failed: 0 });
  });

  test('sends to every device at once, so one slow device does not hold up the rest', async () => {
    await sub(userA, 'ep-1');
    await sub(userA, 'ep-2');
    pushLimits.sendTimeoutMs = 500;
    const waiting: Array<() => void> = [];
    setPushSenderForTest({
      send() {
        return new Promise<PushResult>((resolve) => {
          waiting.push(() => resolve({ kind: 'ok' }));
          if (waiting.length === 2) for (const answer of waiting) answer();
        });
      },
    });

    expect(await notifyUser(userA, PAYLOAD)).toEqual({ sent: 2, pruned: 0, failed: 0 });
  });

  test('a device that never answers gives up at the deadline and counts as a transient failure', async () => {
    await sub(userA, 'ep-hung');
    pushLimits.sendTimeoutMs = 50;
    setPushSenderForTest({ send: () => new Promise<PushResult>(() => {}) });

    expect(await notifyUser(userA, PAYLOAD)).toEqual({ sent: 0, pruned: 0, failed: 1 });
    const rows = await repos().pushSubscriptions.findByUser(userA);
    expect(rows[0]?.failureCount).toBe(1);
  });

  test('no more sends run at once than the cap', async () => {
    pushLimits.maxConcurrentSends = 2;
    for (let i = 0; i < 6; i++) await sub(userA, `ep-cap-${i}`);
    let running = 0;
    let peak = 0;
    setPushSenderForTest({
      async send() {
        running += 1;
        peak = Math.max(peak, running);
        await Bun.sleep(5);
        running -= 1;
        return { kind: 'ok' };
      },
    });

    expect((await notifyUser(userA, PAYLOAD)).sent).toBe(6);
    expect(peak).toBe(2);
  });

  test('best-effort: a sender that THROWS is swallowed + does not abort the fan-out', async () => {
    await sub(userA, 'ep-1');
    await sub(userA, 'ep-2');
    let calls = 0;
    setPushSenderForTest({
      async send() {
        calls += 1;
        throw new Error('boom');
      },
    });

    const summary = await notifyUser(userA, PAYLOAD);
    expect(calls).toBe(2);
    expect(summary.failed).toBe(2);
    expect(await repos().pushSubscriptions.findByUser(userA)).toHaveLength(2);
  });

  test('scope: only the target user subscriptions are sent to', async () => {
    await sub(userA, 'ep-a');
    await sub(userB, 'ep-b');
    const sender = scriptedSender();
    setPushSenderForTest(sender);

    await notifyUser(userA, PAYLOAD);
    expect(sender.calls).toEqual(['ep-a']);
  });
});
