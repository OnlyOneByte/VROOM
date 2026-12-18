import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createTestApp,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { UI_LANGUAGES } from '../routes';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface SettingsBody {
  data: { language: string | null; currencyUnit: string };
}

async function getSettings(): Promise<SettingsBody['data']> {
  const res = await ctx.authed('GET', '/api/v1/settings');
  return (await json<SettingsBody>(res)).data;
}

describe('PUT/GET /settings language', () => {
  test('a fresh user has no language, so the app follows the browser', async () => {
    expect((await getSettings()).language).toBeNull();
  });

  test('a supported language round-trips and can be cleared again', async () => {
    const res = await ctx.authed('PUT', '/api/v1/settings', { language: 'es' });
    expect(res.status).toBe(200);
    expect((await getSettings()).language).toBe('es');
    await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'EUR' });
    expect((await getSettings()).language).toBe('es');
    await ctx.authed('PUT', '/api/v1/settings', { language: null });
    expect((await getSettings()).language).toBeNull();
  });

  test('an unsupported language is refused', async () => {
    const res = await ctx.authed('PUT', '/api/v1/settings', { language: 'xx' });
    expect(res.status).toBe(400);
    expect((await getSettings()).language).toBeNull();
  });

  test('the session check carries the saved language, so every device can apply it', async () => {
    const languageOnMe = async () =>
      (
        await json<{ data: { language: string | null } }>(
          await ctx.authed('GET', '/api/v1/auth/me')
        )
      ).data.language;
    expect(await languageOnMe()).toBeNull();
    await ctx.authed('PUT', '/api/v1/settings', { language: 'es' });
    expect(await languageOnMe()).toBe('es');
  });

  test('the accepted languages are exactly the frontend locales', () => {
    const path = join(import.meta.dir, '../../../../../frontend/project.inlang/settings.json');
    const settings = JSON.parse(readFileSync(path, 'utf8')) as { locales: string[] };
    expect([...UI_LANGUAGES]).toEqual(settings.locales);
  });
});
