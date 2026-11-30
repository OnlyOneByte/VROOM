import {
  sendNotification,
  setVapidDetails,
  WebPushError,
  type PushSubscription as WebPushSubscription,
} from 'web-push';
import { repos } from '../../app-context';
import { CONFIG } from '../../config';
import type { PushSubscription } from '../../db/schema';
import { SyncError } from '../../errors';
import { logger } from '../../utils/logger';
import { withTimeout } from '../../utils/timeout';
import { isAllowedPushEndpoint } from './push-endpoint';

export interface PushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  dueOdometer?: number;
  distanceLabel?: string;
}

export type PushResult = { kind: 'ok' } | { kind: 'gone' } | { kind: 'transientError' };

export interface PushSender {
  send(subscription: PushSubscription, payload: PushPayload): Promise<PushResult>;
}

let vapidConfigured = false;

function ensureVapidConfigured(): void {
  if (vapidConfigured) return;
  const { vapidSubject, vapidPublicKey, vapidPrivateKey } = CONFIG.push;
  if (!(vapidSubject && vapidPublicKey && vapidPrivateKey)) {
    throw new Error('VAPID keypair is not configured');
  }
  setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
  vapidConfigured = true;
}

const webPushSender: PushSender = {
  async send(subscription, payload) {
    if (!isAllowedPushEndpoint(subscription.endpoint)) {
      logger.warn('Push send: refusing a non-allowlisted endpoint host (SSRF guard)', {
        subscriptionId: subscription.id,
      });
      return { kind: 'gone' };
    }
    ensureVapidConfigured();
    const target: WebPushSubscription = {
      endpoint: subscription.endpoint,
      keys: { p256dh: subscription.p256dh, auth: subscription.auth },
    };
    try {
      await sendNotification(target, JSON.stringify(payload), {
        timeout: CONFIG.validation.push.sendTimeoutMs,
      });
      return { kind: 'ok' };
    } catch (err) {
      if (err instanceof WebPushError && (err.statusCode === 404 || err.statusCode === 410)) {
        return { kind: 'gone' };
      }
      return { kind: 'transientError' };
    }
  },
};

let activeSender: PushSender = webPushSender;

export function setPushSenderForTest(sender: PushSender | null): void {
  activeSender = sender ?? webPushSender;
}

type NotifySummary = { sent: number; pruned: number; failed: number };

let sendsActive = 0;
const sendsWaiting: Array<() => void> = [];

async function withSendSlot<T>(run: () => Promise<T>): Promise<T> {
  if (sendsActive < CONFIG.validation.push.maxConcurrentSends) sendsActive += 1;
  else await new Promise<void>((resolve) => sendsWaiting.push(resolve));
  try {
    return await run();
  } finally {
    const next = sendsWaiting.shift();
    if (next) next();
    else sendsActive -= 1;
  }
}

function sendWithDeadline(
  sender: PushSender,
  sub: PushSubscription,
  payload: PushPayload
): Promise<PushResult> {
  const { sendTimeoutMs } = CONFIG.validation.push;
  return withSendSlot(() =>
    withTimeout(sender.send(sub, payload), sendTimeoutMs, 'Push send').catch((err) => {
      if (err instanceof SyncError) return { kind: 'transientError' } as const;
      throw err;
    })
  );
}

async function sendToSubscription(
  sender: PushSender,
  sub: PushSubscription,
  payload: PushPayload,
  summary: NotifySummary
): Promise<boolean> {
  const result = await sendWithDeadline(sender, sub, payload);
  if (result.kind === 'ok') {
    await repos().pushSubscriptions.markSuccess(sub.id);
    summary.sent += 1;
    return true;
  }
  if (result.kind === 'gone') {
    await repos().pushSubscriptions.prune(sub.id);
    summary.pruned += 1;
    return false;
  }
  const failures = await repos().pushSubscriptions.incrementFailure(sub.id);
  summary.failed += 1;
  if (failures >= CONFIG.validation.push.maxConsecutiveFailures) {
    await repos().pushSubscriptions.prune(sub.id);
    summary.pruned += 1;
    return false;
  }
  return true;
}

export async function notifyUser(
  userId: string,
  ...payloads: PushPayload[]
): Promise<NotifySummary> {
  const summary: NotifySummary = { sent: 0, pruned: 0, failed: 0 };
  const sender = activeSender;
  try {
    if (sender === webPushSender && !CONFIG.push.enabled) return summary;

    let live = await repos().pushSubscriptions.findByUser(userId);
    for (const payload of payloads) {
      const kept = await Promise.all(
        live.map((sub) =>
          sendToSubscription(sender, sub, payload, summary).catch((err) => {
            summary.failed += 1;
            logger.warn('Push notify: a single subscription failed', {
              userId,
              error: err instanceof Error ? err.message : String(err),
            });
            return true;
          })
        )
      );
      live = live.filter((_, i) => kept[i]);
    }
  } catch (err) {
    // Log the error message only: payloads and keys must never reach logs.
    logger.warn('Push notifyUser failed (best-effort, swallowed)', {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return summary;
}

const inFlight = new Set<Promise<NotifySummary>>();

export function queuePush(userId: string, ...payloads: PushPayload[]): void {
  const delivery = notifyUser(userId, ...payloads);
  inFlight.add(delivery);
  void delivery.finally(() => inFlight.delete(delivery));
}

export async function settlePushDeliveries(): Promise<void> {
  await Promise.all([...inFlight]);
}
