import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { CONFIG } from '../../../config';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import {
  communityStatsJobScheduled,
  startCommunityStatsJob,
  stopCommunityStatsJob,
} from '../aggregator';

let ctx: TestApp;
const config = CONFIG as { env: string };
const community = CONFIG.communityStats as { mode: string; modeLocked: boolean };
const was = { env: config.env, mode: community.mode, modeLocked: community.modeLocked };

beforeEach(async () => {
  ctx = await createTestApp();
  config.env = 'development';
  community.mode = 'local';
  community.modeLocked = false;
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  stopCommunityStatsJob();
  config.env = was.env;
  community.mode = was.mode;
  community.modeLocked = was.modeLocked;
  return ctx.close();
});

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(10);
  expect(check()).toBe(true);
}

describe('the community stats job', () => {
  test('stopped while a refresh is running, it does not schedule the next one', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let refreshing = false;
    const repository = repos().communityStats;
    const original = repository.noiseKey.bind(repository);
    const spy = spyOn(repository, 'noiseKey').mockImplementation(async (scope) => {
      refreshing = true;
      await gate;
      return original(scope);
    });
    try {
      await startCommunityStatsJob();
      await until(() => refreshing);
      expect(communityStatsJobScheduled()).toBe(false);
      stopCommunityStatsJob();
      release();
      await Bun.sleep(50);
      expect(communityStatsJobScheduled()).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test('stopped and started again during a refresh, it never runs two at once', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const repository = repos().communityStats;
    const original = repository.noiseKey.bind(repository);
    let calls = 0;
    const spy = spyOn(repository, 'noiseKey').mockImplementation(async (scope) => {
      calls++;
      await gate;
      return original(scope);
    });
    try {
      await startCommunityStatsJob();
      await until(() => calls === 1);
      stopCommunityStatsJob();
      await startCommunityStatsJob();
      await Bun.sleep(50);
      expect(calls).toBe(1);
      release();
      await until(() => communityStatsJobScheduled());
      expect(calls).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('stopped while it is still starting, it never schedules', async () => {
    const starting = startCommunityStatsJob();
    stopCommunityStatsJob();
    await starting;
    expect(communityStatsJobScheduled()).toBe(false);
  });

  test('a second start while one is running does not add another timer', async () => {
    const lookups = spyOn(repos().communityStats, 'lastRefreshedAt');
    try {
      await Promise.all([startCommunityStatsJob(), startCommunityStatsJob()]);
      expect(lookups).toHaveBeenCalledTimes(1);
    } finally {
      lookups.mockRestore();
    }
  });
});
