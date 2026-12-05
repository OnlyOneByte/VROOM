import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../config';
import { serverOptions } from '../server-options';

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX = join(HERE, '..', 'index.ts');

describe('Bun server options honor the configured HOST', () => {
  test('index.ts hands Bun the shared server options', () => {
    const src = readFileSync(INDEX, 'utf8');
    expect(src.length, `unreadable/empty: ${INDEX}`).toBeGreaterThan(100);
    expect(
      /export default serverOptions;/.test(src),
      'index.ts must `export default serverOptions` so the options tested here are the ones Bun gets'
    ).toBe(true);
    expect(typeof serverOptions.fetch).toBe('function');
  });

  test('hostname is passed from CONFIG.server.host', () => {
    const optionsSrc = readFileSync(join(HERE, '..', 'server-options.ts'), 'utf8');
    expect(
      /hostname\s*:\s*CONFIG\.server\.host\b/.test(optionsSrc),
      'server-options.ts must read the hostname from CONFIG.server.host, not a literal that ' +
        'happens to equal the default HOST.'
    ).toBe(true);
    expect(
      serverOptions.hostname,
      'The server options must pass `hostname: CONFIG.server.host` to Bun. Without it HOST is ' +
        'read, validated and ignored, and the server binds every interface no matter what the ' +
        'operator set.'
    ).toBe(CONFIG.server.host);
  });

  test('port is still passed from CONFIG.server.port (the sibling setting)', () => {
    expect(serverOptions.port).toBe(CONFIG.server.port);
  });

  test('reusePort is off so a second backend on the same port fails to bind', () => {
    expect(
      'reusePort' in serverOptions,
      'The server options must not set `reusePort`. With it a second backend binds the same ' +
        'port without error and the kernel splits requests between the two processes.'
    ).toBe(false);
  });
});
