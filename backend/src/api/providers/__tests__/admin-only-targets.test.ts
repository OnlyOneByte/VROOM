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
  explainRefusal,
  outboundResolver,
} from '../../../utils/outbound-url';
import { capabilityFailure } from '../backup-strategies/zip-strategy';
import { healthCodeOf, healthFailure, recordProviderHealth } from '../provider-status';

const REASON = 'Private network targets need an admin; sign in again as the listed admin.';

let ctx: TestApp;
const stubLookup = outboundResolver.lookup;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  outboundResolver.lookup = stubLookup;
  ctx.close();
});

function refusalOf(raw: string): unknown {
  try {
    assertSafeOutboundUrl(raw, 'S3 endpoint', ADMIN_ONLY_PRIVATE);
  } catch (error) {
    return error;
  }
  return undefined;
}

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

describe('a plain-http host name for an owner who is not an admin', () => {
  test('that resolves to the private network gets the admin-only reason', async () => {
    outboundResolver.lookup = async () => ['192.168.1.20'];
    const explained = await explainRefusal(refusalOf('http://nas.home.example:9000'));
    expect(explained).toBeInstanceOf(AdminOnlyTargetError);
    expect(healthCodeOf(explained)).toBe('admin_only');
  });

  test('that resolves to a public address keeps the https reason', async () => {
    outboundResolver.lookup = async () => ['93.184.216.34'];
    const explained = await explainRefusal(refusalOf('http://files.example.com'));
    expect(explained).toBeInstanceOf(EndpointNotAllowedError);
    expect(explained).not.toBeInstanceOf(AdminOnlyTargetError);
    expect(healthCodeOf(explained)).toBe('endpoint');
  });

  test('that does not resolve keeps the https reason', async () => {
    outboundResolver.lookup = async () => {
      throw new Error('no such host');
    };
    const original = refusalOf('http://nas.home.example:9000');
    expect(await explainRefusal(original)).toBe(original);
  });

  test('other refusals pass through untouched', async () => {
    const error = new EndpointNotAllowedError('S3 endpoint must point to a public host');
    expect(await explainRefusal(error)).toBe(error);
  });

  test("a member's saved provider at such a host is built with the admin-only reason", async () => {
    outboundResolver.lookup = async () => ['192.168.1.20'];
    const { getStorageProviderRegistry } = await import('../domains/storage/registry');
    const { encrypt } = await import('../../../utils/encryption');
    const { CONFIG } = await import('../../../config');
    const admins = CONFIG as { adminEmails: string[] };
    const before = admins.adminEmails;
    admins.adminEmails = ['someone-else@example.com'];
    try {
      const id = `lan-${crypto.randomUUID()}`;
      await ctx.sql.run(
        `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
         VALUES (?, ?, 'storage', 's3', 'Home MinIO', ?, ?, 'active')`,
        [
          id,
          ctx.user.id,
          encrypt(JSON.stringify({ accessKeyId: 'a', secretAccessKey: 'b' }), {
            rowId: id,
            userId: ctx.user.id,
            domain: 'storage',
          }),
          JSON.stringify({
            endpoint: 'http://nas.home.example:9000',
            bucket: 'b',
            region: 'us-east-1',
          }),
        ]
      );
      const [row] = await appContext()
        .asyncDb.select()
        .from(userProviders)
        .where(eq(userProviders.id, id));
      const refusal = await getStorageProviderRegistry()
        .createProviderInstance(row as never)
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(AdminOnlyTargetError);
    } finally {
      admins.adminEmails = before;
    }
  });
});
