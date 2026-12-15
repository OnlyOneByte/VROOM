import { describe, expect, test } from 'bun:test';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { VEHICLE_KINDS, VEHICLE_TYPES } from '../../../db/types';
import { ValidationError } from '../../../errors';
import { ALLOW_PRIVATE, BLOCK_PRIVATE } from '../../../utils/outbound-url';
import { AGE_BAND_LABELS, ageBand, COMMUNITY_SCHEMA_VERSION } from '../aggregator';
import {
  buildSubmission,
  collectorOrigin,
  freshStats,
  MAX_UPLOAD_BUCKETS,
  parseStatsFile,
  sharableBucketKey,
} from '../collector-payload';
import {
  challengeBits,
  contentDigest,
  exportCollectorKey,
  generateCollectorKey,
  importCollectorKey,
  leadingZeroBits,
  nextCreated,
  signRequest,
  solveChallenge,
  userBand,
} from '../collector-protocol';

describe('collector request signing', () => {
  test('signs the documented signature base, verifiable with the public key id alone', () => {
    const key = generateCollectorKey();
    const body = new TextEncoder().encode('{"a":1}');
    const headers = signRequest(
      { method: 'PUT', authority: 'Stats.Example.org', path: '/v1/submission' },
      body,
      key,
      1_765_000_000
    );
    const digest = `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
    expect(headers['content-digest']).toBe(digest);
    const params = `("@method" "@authority" "@path" "content-digest");created=1765000000;keyid="${key.keyId}";alg="ed25519"`;
    expect(headers['signature-input']).toBe(`sig1=${params}`);
    const base = [
      '"@method": PUT',
      '"@authority": stats.example.org',
      '"@path": /v1/submission',
      `"content-digest": ${digest}`,
      `"@signature-params": ${params}`,
    ].join('\n');
    const signature = /^sig1=:([A-Za-z0-9+/]{86}==):$/.exec(headers.signature ?? '')?.[1];
    expect(signature).toBeDefined();
    const publicKey = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: key.keyId },
      format: 'jwk',
    });
    expect(verify(null, Buffer.from(base), publicKey, Buffer.from(signature ?? '', 'base64'))).toBe(
      true
    );
  });

  test('a key survives being stored and read back', () => {
    const key = generateCollectorKey();
    expect(key.keyId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const restored = importCollectorKey(key.keyId, exportCollectorKey(key));
    const body = new Uint8Array();
    const parts = { method: 'DELETE', authority: 'a.example', path: '/v1/instance' };
    expect(signRequest(parts, body, restored, 5)).toEqual(signRequest(parts, body, key, 5));
  });

  test('an empty body has the digest of zero bytes', () => {
    expect(contentDigest(new Uint8Array())).toBe(
      'sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:'
    );
  });

  test('the created counter never repeats or goes back, even within one second', () => {
    expect(nextCreated(0, 1_000_500)).toBe(1000);
    expect(nextCreated(1000, 1_000_900)).toBe(1001);
    expect(nextCreated(2000, 1_000_000)).toBe(2001);
  });
});

describe('proof of work', () => {
  test('finds a nonce that meets the target, bound to the key', async () => {
    const challenge = '10.1765000000.abcdefghijklmnopqrstuv.mac';
    const nonce = await solveChallenge(challenge, 'key-a');
    const digest = createHash('sha256').update(`${challenge}.key-a.${nonce}`).digest();
    expect(leadingZeroBits(digest)).toBeGreaterThanOrEqual(10);
  });

  test('refuses a challenge that asks for an unreasonable amount of work', async () => {
    await expect(solveChallenge('40.1.x.y', 'key-a')).rejects.toThrow();
    await expect(solveChallenge('25.1.x.y', 'key-a')).rejects.toThrow();
    await expect(solveChallenge('nonsense', 'key-a')).rejects.toThrow();
    expect(challengeBits('24.1.x.y')).toBe(24);
    expect(challengeBits('25.1.x.y')).toBeNull();
  });

  test('stops when asked to', async () => {
    const signal = AbortSignal.abort();
    await expect(solveChallenge('24.1.x.y', 'key-a', signal)).rejects.toThrow();
  });
});

describe('the user band', () => {
  test('is a band, never a count', () => {
    expect([0, 9, 10, 49, 50, 249, 250, 999, 1000, 50_000].map(userBand)).toEqual([
      '1-9',
      '1-9',
      '10-49',
      '10-49',
      '50-249',
      '50-249',
      '250-999',
      '250-999',
      '1000+',
      '1000+',
    ]);
  });
});

const row = (bucketKey: string, unit: string, nPublished = 30, mean = 12) => ({
  bucketKey,
  unit,
  nPublished,
  mean,
  schemaVersion: COMMUNITY_SCHEMA_VERSION,
});

describe('the weekly submission', () => {
  test('carries only published buckets the collector accepts, in its exact shape', () => {
    const submission = buildSubmission(
      [
        row('efficiency|honda-civic|2019|gas', 'km_per_l'),
        row('running_cost|gas|car|USD|-', 'cents_per_km', 40, 9.1),
        row('efficiency|honda-civic|2019|gas', 'km_per_l'),
        row('efficiency|tesla-model-3|2021|electric', 'km_per_l'),
        row('insurance|USD|us-ca|6-9', 'cents_per_year'),
        row('maintenance|3-5|gas|car|USD', 'cents_per_year', 12),
        row('maintenance|6-9|gas|car|USD', 'cents_per_year', 5),
        { ...row('insurance|GBP|GB|6-9', 'cents_per_year'), schemaVersion: 1 },
      ],
      12,
      '0.2.0',
      10
    );
    expect(submission).toEqual({
      v: 1,
      schemaVersion: COMMUNITY_SCHEMA_VERSION,
      software: '0.2.0',
      users: '10-49',
      buckets: [
        { k: 'efficiency|honda-civic|2019|gas', u: 'km_per_l', n: 30, m: 12 },
        { k: 'running_cost|gas|car|USD|-', u: 'cents_per_km', n: 40, m: 9.1 },
      ],
    });
  });

  test('without a shareable bucket it sends an empty list, so the old one stops counting', () => {
    expect(buildSubmission([], 50, '0.2.0', 10)?.buckets).toEqual([]);
    expect(buildSubmission([row('bad|key', 'km_per_l')], 50, '0.2.0', 10)?.buckets).toEqual([]);
    expect(buildSubmission([], 50, 'dev', 10)).toBeNull();
  });

  test("leaves out groups smaller than this server's published minimum", () => {
    const rows = [
      row('efficiency|honda-civic|2019|gas', 'km_per_l', 20),
      row('efficiency|honda-fit|2019|gas', 'km_per_l', 30),
    ];
    expect(buildSubmission(rows, 50, '0.2.0', 30)?.buckets.map((b) => b.k)).toEqual([
      'efficiency|honda-fit|2019|gas',
    ]);
    expect(buildSubmission(rows, 50, '0.2.0', 5)?.buckets).toHaveLength(2);
    expect(
      buildSubmission([row('efficiency|honda-civic|2019|gas', 'km_per_l', 5)], 50, '0.2.0', 5)
        ?.buckets
    ).toEqual([]);
  });

  test('drops a bucket the collector would refuse and keeps the rest', () => {
    const nextYear = new Date().getUTCFullYear() + 2;
    const rows = [
      row('efficiency|honda-civic|2099|gas', 'km_per_l'),
      row('efficiency|honda-civic|1899|gas', 'km_per_l'),
      row(`efficiency|honda-civic|${nextYear + 1}|gas`, 'km_per_l'),
      row(`efficiency|honda-civic|${nextYear}|gas`, 'km_per_l'),
      row('efficiency|honda-fit|1900|gas', 'km_per_l'),
      row('efficiency|honda-jazz|2019|gas', 'km_per_l', 30, 601),
      row('efficiency|honda-crv|2019|gas', 'km_per_l', 1_000_005),
    ];
    expect(buildSubmission(rows, 50, '0.2.0', 10)?.buckets.map((b) => b.k)).toEqual([
      `efficiency|honda-civic|${nextYear}|gas`,
      'efficiency|honda-fit|1900|gas',
    ]);
  });

  test('stops at the collector bucket limit', () => {
    const rows = Array.from({ length: MAX_UPLOAD_BUCKETS + 10 }, (_, i) =>
      row(`efficiency|model-${i}|2019|gas`, 'km_per_l')
    );
    expect(buildSubmission(rows, 50, '0.2.0', 10)?.buckets).toHaveLength(MAX_UPLOAD_BUCKETS);
  });

  test('bucket keys follow the shared schema', () => {
    expect(sharableBucketKey('efficiency|tesla-model-3|2021|electric', 'km_per_kwh')).toBe(true);
    expect(sharableBucketKey('insurance|USD|US-CA|15+', 'cents_per_year')).toBe(true);
    expect(sharableBucketKey('insurance|USD|US-CA|15+', 'km_per_l')).toBe(false);
    expect(sharableBucketKey('running_cost|gas|boat|USD|-', 'cents_per_km')).toBe(false);
  });

  test('every vehicle type, kind and age band the backend defines is shared', () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const bands = new Set(
      Array.from({ length: 40 }, (_, age) => ageBand(now.getUTCFullYear() - age, now))
    );
    expect([...bands]).toEqual([...AGE_BAND_LABELS]);
    for (const type of VEHICLE_TYPES) {
      expect(sharableBucketKey(`efficiency|m|2020|${type}`, unitFor(type))).toBe(true);
      for (const kind of VEHICLE_KINDS) {
        expect(sharableBucketKey(`running_cost|${type}|${kind}|USD|-`, 'cents_per_km')).toBe(true);
        for (const band of bands) {
          const key = `maintenance|${band}|${type}|${kind}|USD`;
          expect(sharableBucketKey(key, 'cents_per_year')).toBe(true);
        }
      }
    }
    for (const band of bands) {
      expect(sharableBucketKey(`insurance|USD|US-CA|${band}`, 'cents_per_year')).toBe(true);
    }
  });
});

const unitFor = (type: string) => (type === 'electric' ? 'km_per_kwh' : 'km_per_l');

const statsFile = (buckets: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    v: 1,
    schemaVersion: COMMUNITY_SCHEMA_VERSION,
    generatedAt: '2026-12-07T03:00:00.000Z',
    instances: 12,
    buckets,
    ...extra,
  });

describe('the global stats file', () => {
  const civic = { k: 'efficiency|honda-civic|2019|gas', u: 'km_per_l', m: 15.1, n: 340, i: 9 };

  test('is read into buckets by key', () => {
    const parsed = parseStatsFile(statsFile([civic]));
    expect(parsed?.generatedAt).toBe('2026-12-07T03:00:00.000Z');
    expect(parsed?.buckets.get(civic.k)).toEqual({
      unit: 'km_per_l',
      mean: 15.1,
      n: 340,
      instances: 9,
    });
  });

  test('is refused whole when its shape is off', () => {
    expect(parseStatsFile('not json')).toBeNull();
    expect(parseStatsFile(statsFile([civic], { v: 2 }))).toBeNull();
    expect(parseStatsFile(statsFile([civic], { schemaVersion: 1 }))).toBeNull();
    expect(parseStatsFile(statsFile([civic], { generatedAt: 'yesterday' }))).toBeNull();
    expect(parseStatsFile(statsFile([{ ...civic, m: 'x' }]))).toBeNull();
    expect(parseStatsFile(statsFile([{ ...civic, i: 0 }]))).toBeNull();
    expect(parseStatsFile(statsFile([civic], { buckets: 'many' }))).toBeNull();
  });

  test('leaves out a bucket with too few servers, an odd key or an implausible average', () => {
    const fit = { ...civic, k: 'efficiency|honda-fit|2019|gas' };
    const parsed = parseStatsFile(
      statsFile([
        civic,
        { ...fit, i: 2 },
        { ...civic, k: 'efficiency|<b>|2019|gas' },
        { ...civic, k: 'efficiency|honda-jazz|2019|gas', m: 1.9 },
        { ...civic, k: 'efficiency|honda-crv|2019|gas', m: 61 },
        { ...civic, k: 'running_cost|gas|car|USD|-', u: 'cents_per_km', m: -1 },
        { ...civic, k: 'efficiency|honda-hrv|2019|gas', i: 3, m: 60 },
      ])
    );
    expect([...(parsed?.buckets.keys() ?? [])]).toEqual([civic.k, 'efficiency|honda-hrv|2019|gas']);
  });

  test('is only shown while it is recent', () => {
    const now = new Date('2026-12-10T00:00:00.000Z');
    const at = (generatedAt: string) => {
      const parsed = parseStatsFile(statsFile([civic], { generatedAt }));
      return parsed ? freshStats(parsed, now) : null;
    };
    expect(at('2026-12-07T03:00:00.000Z')).toBe(true);
    expect(at('2026-12-06T23:00:00.000Z')).toBe(false);
    expect(at('2026-12-10T00:03:00.000Z')).toBe(true);
    expect(at('2026-12-10T01:00:00.000Z')).toBe(false);
  });
});

describe('the collector address', () => {
  test('is an https origin, kept without a trailing slash', () => {
    expect(collectorOrigin(' https://Stats.Example.org/ ', BLOCK_PRIVATE)).toBe(
      'https://stats.example.org'
    );
    expect(collectorOrigin('https://stats.example.org:8443', BLOCK_PRIVATE)).toBe(
      'https://stats.example.org:8443'
    );
  });

  test('refuses plain http, paths, queries, credentials and blocked networks', () => {
    for (const raw of [
      'http://stats.example.org',
      'http://10.0.0.5',
      'https://stats.example.org/collector',
      'https://stats.example.org/?a=1',
      'https://user:pw@stats.example.org',
      'https://169.254.169.254',
      'ftp://stats.example.org',
      'not a url',
    ]) {
      expect(() => collectorOrigin(raw, ALLOW_PRIVATE), raw).toThrow(ValidationError);
    }
    expect(() => collectorOrigin('https://10.0.0.5', BLOCK_PRIVATE)).toThrow(ValidationError);
    expect(collectorOrigin('https://10.0.0.5', ALLOW_PRIVATE)).toBe('https://10.0.0.5');
  });
});
