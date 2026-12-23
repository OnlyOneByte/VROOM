import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { encrypt } from '../../../utils/encryption';
import type {
  BackupOrchestratorResult,
  BackupStrategyContext,
  BackupStrategyResult,
} from '../../sync/backup-strategy';
import { backupStrategyRegistry } from '../../sync/backup-strategy-registry';
import '../../sync/init';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const PROVIDER_TYPE = 'fake-shape-check';
const PROVIDER_ID = 'pshape';

async function seedProviderWithPlaintext(plaintext: string): Promise<void> {
  const credentials = encrypt(plaintext, {
    rowId: PROVIDER_ID,
    userId: ctx.user.id,
    domain: 'storage',
  });
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
     VALUES (?, ?, 'storage', ?, 'Fake', ?, ?, 'active')`,
    [PROVIDER_ID, ctx.user.id, PROVIDER_TYPE, credentials, JSON.stringify({})]
  );
  const backupConfig = {
    providers: { [PROVIDER_ID]: { enabled: true, folderPath: 'B', retentionCount: 5 } },
  };
  await ctx.sql.run('INSERT INTO user_preferences (user_id, backup_config) VALUES (?, ?)', [
    ctx.user.id,
    JSON.stringify(backupConfig),
  ]);
}

describe('backup reads decryptable credentials exactly as before', () => {
  const seen: unknown[] = [];

  beforeEach(() => {
    seen.length = 0;
    backupStrategyRegistry.register(PROVIDER_TYPE, {
      async execute(context: BackupStrategyContext): Promise<BackupStrategyResult> {
        seen.push(context.decryptedCredentials);
        if (!context.decryptedCredentials?.refreshToken) throw new Error('No refresh token');
        return { success: true, capabilities: {} };
      },
    });
  });

  afterEach(() => {
    backupStrategyRegistry.register(PROVIDER_TYPE, {
      async execute() {
        return { success: true, capabilities: {} };
      },
    });
  });

  test('credentials that decrypt to JSON null reach the strategy and leave health alone', async () => {
    await seedProviderWithPlaintext('null');
    const { backupOrchestrator } = await import('../../sync/backup-orchestrator');
    const result = (await backupOrchestrator.execute(
      ctx.user.id,
      'U',
      true
    )) as BackupOrchestratorResult;

    expect(seen).toEqual([null]);
    expect(result.failedProviders).toEqual([PROVIDER_ID]);
    expect(result.results[PROVIDER_ID]).toEqual({
      success: false,
      message: 'No refresh token',
      capabilities: {},
    });
    const health = await ctx.sql.get(
      'SELECT status, last_error_code FROM user_providers WHERE id = ?',
      [PROVIDER_ID]
    );
    expect(health).toEqual({ status: 'active', last_error_code: null });
  });

  test('credentials that are not JSON are still reported unusable with a sanitized message', async () => {
    await seedProviderWithPlaintext('not json at all');
    const { backupOrchestrator } = await import('../../sync/backup-orchestrator');
    const result = (await backupOrchestrator.execute(
      ctx.user.id,
      'U',
      true
    )) as BackupOrchestratorResult;

    expect(seen).toEqual([]);
    expect(result.results[PROVIDER_ID]).toMatchObject({
      success: false,
      message: "Stored credentials can't be read",
      unusable: true,
    });
  });
});

describe('the real S3 ZIP strategy sees decryptable non-object credentials as dev did', () => {
  const S3_ID = 'ps3-array';

  test('credentials that decrypt to [] reach the S3 builder and report its message', async () => {
    await ctx.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
       VALUES (?, ?, 'storage', 's3', 'S3', ?, ?, 'active')`,
      [
        S3_ID,
        ctx.user.id,
        encrypt('[]', { rowId: S3_ID, userId: ctx.user.id, domain: 'storage' }),
        JSON.stringify({ endpoint: 'https://s3.example.com', bucket: 'b', region: 'us-east-1' }),
      ]
    );
    await ctx.sql.run('INSERT INTO user_preferences (user_id, backup_config) VALUES (?, ?)', [
      ctx.user.id,
      JSON.stringify({
        providers: { [S3_ID]: { enabled: true, folderPath: 'B', retentionCount: 5 } },
      }),
    ]);
    const { backupOrchestrator } = await import('../../sync/backup-orchestrator');
    const result = (await backupOrchestrator.execute(
      ctx.user.id,
      'U',
      true
    )) as BackupOrchestratorResult;

    expect(result.failedProviders).toEqual([S3_ID]);
    expect(result.results[S3_ID]?.capabilities.zip).toMatchObject({
      success: false,
      message: 'Invalid S3 credentials: missing accessKeyId or secretAccessKey',
    });
  });
});
