import { describe, expect, test } from 'bun:test';

const logSentinel = 'log-sentinel-1';

function refreshScript(serviceModule: string): string {
  return `
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ access_token: ${JSON.stringify(logSentinel)}, expires_in: 3600, token_type: 'Bearer' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    await import(${JSON.stringify(serviceModule)});
    const { google } = await import('googleapis');
    const client = new google.auth.OAuth2('cid', 'cs', 'http://localhost/callback');
    client.setCredentials({ refresh_token: 'r1' });
    const { token } = await client.getAccessToken();
    console.log(token === ${JSON.stringify(logSentinel)} ? 'refreshed' : 'no-token');
  `;
}

async function refreshWithSdkLoggingOn(serviceModule: string) {
  const proc = Bun.spawn(['bun', '-e', refreshScript(serviceModule)], {
    cwd: `${import.meta.dir}/../../../../..`,
    env: { ...process.env, GOOGLE_SDK_NODE_LOGGING: 'true' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  return { stdout, stderr };
}

describe('Google SDK debug logging', () => {
  for (const service of [
    'google-photos-service',
    'google-drive-service',
    'google-sheets-service',
  ]) {
    test(`an OAuth refresh never writes the access token to the logs once ${service} loads`, async () => {
      const { stdout, stderr } = await refreshWithSdkLoggingOn(
        `./src/api/providers/services/${service}`
      );
      expect(stdout.trim()).toBe('refreshed');
      expect(stderr).not.toContain(logSentinel);
      expect(stdout).not.toContain(logSentinel);
    });
  }
});
