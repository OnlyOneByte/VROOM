import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type {
  GeoFeatures,
  GeoProvider,
  GeoProviderSettings,
} from '../../api/providers/domains/geo/geo-provider';
import { logger } from '../../utils/logger';
import { ALLOW_PRIVATE, outboundResolver, urlForAddress } from '../../utils/outbound-url';

export interface GeoContractSubject {
  create: (settings: GeoProviderSettings) => GeoProvider;
  features: GeoFeatures;
  okResponse: unknown;
  path: string;
  coordinates: { lat: string; lng: string };
  credential: { header: string; value: (key: string) => string } | { query: string } | null;
}

interface SeenRequest {
  method: string;
  path: string;
  at: number;
  headers: Headers;
  query: URLSearchParams;
}

const API_KEY = 'geo-contract-secret-key';
const POINT = { latE6: 47_606_200, lngE6: -122_332_100 };
const POINT_TEXT = ['47.6062', '122.3321'];

export function describeGeoContract(name: string, subject: GeoContractSubject): void {
  describe(`${name} geocoder contract`, () => {
    const seen: SeenRequest[] = [];
    const lookups: string[] = [];
    let status = 200;
    let server: ReturnType<typeof Bun.serve>;
    let host = 0;
    const originalLookup = outboundResolver.lookup;
    const originalConnectUrl = outboundResolver.connectUrl;

    beforeAll(() => {
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
          const url = new URL(request.url);
          seen.push({
            method: request.method,
            path: url.pathname,
            at: performance.now(),
            headers: request.headers,
            query: url.searchParams,
          });
          return status === 200
            ? Response.json(subject.okResponse)
            : new Response(`upstream failure near ${POINT_TEXT.join(',')} for ${API_KEY}`, {
                status,
              });
        },
      });
      outboundResolver.connectUrl = urlForAddress;
      outboundResolver.lookup = async (hostname: string) => {
        lookups.push(hostname);
        return ['127.0.0.1'];
      };
    });
    afterAll(() => {
      outboundResolver.lookup = originalLookup;
      outboundResolver.connectUrl = originalConnectUrl;
      server.stop(true);
    });
    afterEach(() => {
      seen.length = 0;
      lookups.length = 0;
      status = 200;
    });

    const instance = (apiKey: string | undefined = API_KEY) =>
      subject.create({
        outbound: ALLOW_PRIVATE,
        baseUrl: `http://geo-${++host}.test:${server.port}`,
        ...(apiKey && { apiKey }),
      });
    const reverse = (provider: GeoProvider) => provider.reverse({ ...POINT, lang: 'en', limit: 5 });

    test('sends a GET with the point, a real User-Agent and the language', async () => {
      const candidates = await reverse(instance());
      expect(seen).toHaveLength(1);
      expect(seen[0]?.method).toBe('GET');
      expect(seen[0]?.path).toBe(subject.path);
      expect(seen[0]?.query.get(subject.coordinates.lat)).toBe('47.6062');
      expect(seen[0]?.query.get(subject.coordinates.lng)).toBe('-122.3321');
      expect(seen[0]?.headers.get('user-agent')).toMatch(/^VROOM/);
      expect(seen[0]?.headers.get('accept-language')).toBe('en');
      expect(candidates.length).toBeGreaterThan(0);
      for (const candidate of candidates) {
        expect(Object.keys(candidate).sort()).toEqual(['address', 'distanceM', 'kind', 'label']);
        expect(['fuel_station', 'charger', 'place', 'address']).toContain(candidate.kind);
        expect(candidate.label).not.toBe('');
        expect(Number.isInteger(candidate.distanceM)).toBe(true);
      }
    });

    test('sends a key only where the vendor reads it', async () => {
      await reverse(instance());
      const request = seen[0];
      const { credential } = subject;
      if (credential && 'header' in credential) {
        expect(request?.headers.get(credential.header)).toBe(credential.value(API_KEY));
      } else if (credential) {
        expect(request?.query.get(credential.query)).toBe(API_KEY);
      } else {
        const sent = [...(request?.headers.values() ?? []), ...(request?.query.values() ?? [])];
        expect(sent.some((value) => value.includes(API_KEY))).toBe(false);
        expect(request?.headers.has('authorization')).toBe(false);
      }
    });

    test('without a key, it sends no credential', async () => {
      await reverse(instance(undefined));
      expect(seen).toHaveLength(1);
      expect(seen[0]?.headers.has('authorization')).toBe(false);
      const { credential } = subject;
      if (credential && 'header' in credential) {
        expect(seen[0]?.headers.has(credential.header)).toBe(false);
      } else if (credential) {
        expect(seen[0]?.query.has(credential.query)).toBe(false);
      }
    });

    test('a non-2xx answer is an error that names no coordinates or key, in logs too', async () => {
      status = 500;
      const warn = spyOn(logger, 'warn');
      try {
        const error = await reverse(instance()).then(
          () => null,
          (err: unknown) => err as Error
        );
        expect(error).toBeInstanceOf(Error);
        const logged = JSON.stringify(warn.mock.calls);
        for (const secret of [...POINT_TEXT, API_KEY]) {
          expect(error?.message).not.toContain(secret);
          expect(logged).not.toContain(secret);
        }
      } finally {
        warn.mockRestore();
      }
    });

    test('the request carries a timeout and fails when it fires', async () => {
      const timeouts: number[] = [];
      const spy = spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        timeouts.push(ms);
        return AbortSignal.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      });
      try {
        const error = await reverse(instance()).then(
          () => null,
          (err: unknown) => err as Error
        );
        expect(error).toBeInstanceOf(Error);
        expect(error?.message).not.toContain(POINT_TEXT[0] as string);
      } finally {
        spy.mockRestore();
      }
      expect(timeouts.length).toBeGreaterThan(0);
      expect(timeouts.every((ms) => ms > 0)).toBe(true);
    });

    test('the base URL goes through the pinned outbound resolver', async () => {
      await reverse(instance());
      expect(lookups).toContain(`geo-${host}.test`);
    });

    test('back-to-back lookups keep to the server rate limit', async () => {
      const provider = instance();
      await reverse(provider);
      await reverse(provider);
      expect(seen).toHaveLength(2);
      const gap = (seen[1]?.at ?? 0) - (seen[0]?.at ?? 0);
      expect(gap).toBeGreaterThanOrEqual(subject.features.minIntervalMs - 50);
    });

    test('has an attribution to show next to its results', () => {
      expect(subject.features.attribution.trim()).not.toBe('');
    });
  });
}
