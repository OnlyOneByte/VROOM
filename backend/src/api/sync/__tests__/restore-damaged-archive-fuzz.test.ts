import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { AppError } from '../../../errors';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';

const CASES = 60;

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

function damage(archive: Buffer, i: number, random: () => number): Buffer {
  if (i % 2 === 0) return archive.subarray(0, Math.floor(random() * archive.length));
  const damaged = Buffer.from(archive);
  for (let flips = 1 + Math.floor(random() * 3); flips > 0; flips--) {
    const at = Math.floor(random() * damaged.length);
    damaged[at] = (damaged[at] ?? 0) ^ (1 + Math.floor(random() * 255));
  }
  return damaged;
}

describe('a damaged backup archive', () => {
  test(`${CASES} random truncations and byte flips are refused as a bad request, never a server error`, async () => {
    const { backupService } = await import('../backup');
    const { restoreService } = await import('../restore');
    await ctx.authed('POST', '/api/v1/vehicles', { make: 'Honda', model: 'Civic', year: 2021 });
    const archive = await backupService.exportAsZip(ctx.user.id);
    const random = seeded(967);
    let refused = 0;

    for (let i = 0; i < CASES; i++) {
      try {
        await restoreService.restoreFromBackup(ctx.user.id, damage(archive, i, random), 'preview');
      } catch (error) {
        expect(error, `case ${i}: ${String(error)}`).toBeInstanceOf(AppError);
        expect((error as AppError).statusCode, `case ${i}: ${String(error)}`).toBe(400);
        refused++;
      }
    }

    expect(refused).toBeGreaterThan(CASES / 2);
  });
});
