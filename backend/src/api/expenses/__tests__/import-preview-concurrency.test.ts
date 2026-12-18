import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { CONFIG } from '../../../config';
import { importLimits } from '../routes';

function gatedImport() {
  const gates: (() => void)[] = [];
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: c.req.header('x-user') ?? 'u' } as never);
    await next();
  });
  app.post('/import', importLimits, async (c) => {
    await new Promise<void>((release) => gates.push(release));
    return c.json({ ok: true });
  });
  const send = (user: string, dryRun: boolean) =>
    app.request('/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user': user },
      body: JSON.stringify({ csv: 'date,amount', dryRun }),
    });
  const releaseAll = () => {
    for (const release of gates.splice(0)) release();
  };
  return { send, releaseAll };
}

describe('import previews share a bounded number of slots', () => {
  test('one person can run only two previews at once', async () => {
    const user = `preview-${crypto.randomUUID()}`;
    const { send, releaseAll } = gatedImport();
    const first = send(user, true);
    const second = send(user, true);
    await Bun.sleep(5);

    const third = await send(user, true);

    expect(third.status).toBe(429);
    releaseAll();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
  });

  test('previews across all accounts are capped, and the slot frees once one finishes', async () => {
    const { send, releaseAll } = gatedImport();
    const running = Array.from({ length: CONFIG.rateLimit.importPreviewsAtOnce }, () =>
      send(`preview-${crypto.randomUUID()}`, true)
    );
    await Bun.sleep(5);

    const refused = await send(`preview-${crypto.randomUUID()}`, true);

    expect(refused.status).toBe(503);
    releaseAll();
    for (const res of await Promise.all(running)) expect(res.status).toBe(200);
    const later = send(`preview-${crypto.randomUUID()}`, true);
    await Bun.sleep(5);
    releaseAll();
    expect((await later).status).toBe(200);
  });
});
