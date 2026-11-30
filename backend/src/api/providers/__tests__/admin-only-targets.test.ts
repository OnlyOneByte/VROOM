import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { userProviders } from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import {
  ADMIN_ONLY_PRIVATE,
  AdminOnlyTargetError,
  assertSafeOutboundUrl,
  EndpointNotAllowedError,
} from '../../../utils/outbound-url';
import { capabilityFailure } from '../backup-strategies/zip-strategy';
import { healthCodeOf, healthFailure, recordProviderHealth } from '../provider-status';

const REASON = 'Private network targets need an admin; sign in again as the listed admin.';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

async function storageProvider(): Promise<string> {
  const [row] = await appContext()
    .asyncDb.insert(userProviders)
    .values({
      userId: ctx.user.id,
      domain: 'storage',
      providerType: 's3',
      displayName: 'Home MinIO',
      credentials: '',
      config: '{}',
      status: 'active',
    })
    .returning({ id: userProviders.id });
  return row?.id as string;
}

describe('a private target refused because its owner is not an admin', () => {
  test('a private address is refused with its own error, which is still an endpoint refusal', () => {
    let refusal: unknown;
    try {
      assertSafeOutboundUrl('http://192.168.1.20:9000', 'S3 endpoint', ADMIN_ONLY_PRIVATE);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(AdminOnlyTargetError);
    expect(refusal).toBeInstanceOf(EndpointNotAllowedError);
  });

  test('a public host over plain http keeps the plain https reason, not the admin one', () => {
    let refusal: unknown;
    try {
      assertSafeOutboundUrl('http://s3.amazonaws.com', 'S3 endpoint', ADMIN_ONLY_PRIVATE);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(EndpointNotAllowedError);
    expect(refusal).not.toBeInstanceOf(AdminOnlyTargetError);
  });

  test('a public https address is still fine for that owner', () => {
    expect(
      assertSafeOutboundUrl('https://s3.example.com', 'S3 endpoint', ADMIN_ONLY_PRIVATE).host
    ).toBe('s3.example.com');
  });

  test('is reported with the plain reason, not the generic endpoint one', () => {
    const error = new AdminOnlyTargetError('S3 endpoint is on the private network');
    expect(healthCodeOf(error)).toBe('admin_only');
    expect(healthFailure('admin_only').message).toBe(REASON);
    expect(healthCodeOf(new EndpointNotAllowedError('x'))).toBe('endpoint');
  });

  test('a scheduled backup that hits it fails with that reason', () => {
    expect(capabilityFailure(new AdminOnlyTargetError('x'), 'ZIP upload failed')).toEqual({
      success: false,
      failure: 'admin_only',
      message: REASON,
    });
  });

  test('marks the storage provider as needing attention at once, with that reason', async () => {
    const id = await storageProvider();
    await recordProviderHealth(id, healthFailure('admin_only'));
    const [row] = await appContext()
      .asyncDb.select({ status: userProviders.status, code: userProviders.lastErrorCode })
      .from(userProviders)
      .where(eq(userProviders.id, id));
    expect(row).toEqual({ status: 'error', code: 'admin_only' });
  });
});
