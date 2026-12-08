import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { KEYED_FAKE_GEO, KEYED_GEO_QUERY_PARAM } from '../../../test-helpers/fake-keyed-geocoder';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { logger } from '../../../utils/logger';
import { GEO_PROVIDERS, type GeoProviderDescriptor } from '../../providers/domains/geo/registry';

const HERE = { latE6: 47_606_249, lngE6: -122_332_151 };

type Candidate = { label: string; kind: string; address: string; distanceM: number };
type Reverse = { candidates: Candidate[]; attribution: string | null; configured: boolean };

const feature = (name: string, key: string, value: string, lat: number, lng: number) => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [lng, lat] },
  properties: {
    name,
    osm_key: key,
    osm_value: value,
    street: 'Pike Street',
    housenumber: '12',
    postcode: '98101',
    city: 'Seattle',
    country: 'United States',
  },
});

const PHOTON_REPLY = {
  type: 'FeatureCollection',
  features: [
    feature('Corner Cafe', 'amenity', 'cafe', 47.60625, -122.33215),
    feature('Pike Fuel', 'amenity', 'fuel', 47.6066, -122.33215),
    feature('Plug Point', 'amenity', 'charging_station', 47.6068, -122.33215),
  ],
};

const seen: URL[] = [];
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    const url = new URL(request.url);
    seen.push(url);
    if (url.pathname.startsWith('/fail')) return new Response('upstream broke', { status: 500 });
    return Response.json(PHOTON_REPLY);
  },
});
const base = (path = '') => `http://127.0.0.1:${server.port}${path}`;

let ctx: TestApp;

afterAll(() => server.stop(true));
beforeEach(async () => {
  ctx = await createTestApp();
  seen.length = 0;
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function ok<T>(pending: Promise<Response>, status = 200): Promise<T> {
  const res = await pending;
  expect(res.status, await res.clone().text()).toBe(status);
  return (await json<DataEnvelope<T>>(res)).data;
}

const settings = (body: object) => ok(ctx.authed('PUT', '/api/v1/settings', body));

const addPhoton = (baseUrl: string, displayName = 'Photon') =>
  ok<{ id: string }>(
    ctx.authed('POST', '/api/v1/providers', {
      domain: 'geo',
      providerType: 'photon',
      displayName,
      credentials: {},
      config: { baseUrl },
    }),
    201
  );

const reverse = (body: object = HERE) =>
  ok<Reverse>(ctx.authed('POST', '/api/v1/location/reverse', body));

describe('POST /api/v1/location/reverse', () => {
  test('says no place finder is set up, without calling anything', async () => {
    await settings({ locationEnabled: true });
    expect(await reverse()).toEqual({ candidates: [], attribution: null, configured: false });
    expect(seen).toHaveLength(0);
  });

  test('never calls the place finder while location tags are off', async () => {
    await addPhoton(base());
    expect(await reverse()).toEqual({ candidates: [], attribution: null, configured: true });
    expect(seen).toHaveLength(0);
  });

  test('names nearby places, nearest first, with the attribution', async () => {
    await settings({ locationEnabled: true });
    await addPhoton(base());
    const result = await reverse({ ...HERE, lang: 'de-CH' });
    expect(result.configured).toBe(true);
    expect(result.attribution).toBe('Data © OpenStreetMap contributors');
    expect(result.candidates.map((c) => [c.label, c.kind])).toEqual([
      ['Corner Cafe', 'place'],
      ['Pike Fuel', 'fuel_station'],
      ['Plug Point', 'charger'],
    ]);
    expect(result.candidates[1]).toEqual({
      label: 'Pike Fuel',
      kind: 'fuel_station',
      address: 'Pike Street 12, 98101 Seattle, United States',
      distanceM: 45,
    });
    expect(seen[0]?.searchParams.get('lang')).toBe('de');
  });

  test('for a fuel entry, fuel stations and chargers come first', async () => {
    await settings({ locationEnabled: true });
    await addPhoton(base());
    const result = await reverse({ ...HERE, prefer: 'fuel' });
    expect(result.candidates.map((c) => c.label)).toEqual([
      'Pike Fuel',
      'Plug Point',
      'Corner Cafe',
    ]);
  });

  test('sends coordinates rounded to about 11 m, or coarser at the account precision', async () => {
    await settings({ locationEnabled: true });
    await addPhoton(base());
    await reverse();
    expect(seen[0]?.searchParams.get('lat')).toBe('47.6062');
    expect(seen[0]?.searchParams.get('lon')).toBe('-122.3322');

    await settings({ locationPrecision: 'city' });
    await reverse();
    expect(seen[1]?.searchParams.get('lat')).toBe('47.6');
    expect(seen[1]?.searchParams.get('lon')).toBe('-122.3');
  });

  test('uses the place finder chosen as the default', async () => {
    await settings({ locationEnabled: true });
    await addPhoton(base('/first'), 'First');
    const second = await addPhoton(base('/second'), 'Second');
    await settings({ providerDefaults: { geo: second.id } });
    await reverse();
    expect(seen.map((url) => url.pathname)).toEqual(['/second/reverse']);
  });

  test('a failing place finder is a 502 that names no coordinates', async () => {
    await settings({ locationEnabled: true });
    await addPhoton(base('/fail'));
    const warn = spyOn(logger, 'warn');
    try {
      const res = await ctx.authed('POST', '/api/v1/location/reverse', HERE);
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(text).not.toContain('47.6');
      expect(text).not.toContain('122.3');
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('47.6');
      expect(logged).not.toContain('122.3');
    } finally {
      warn.mockRestore();
    }
  });

  describe('a place finder that needs an API key', () => {
    const KEY = 'geo-reverse-test-key';
    const table = GEO_PROVIDERS as Record<string, GeoProviderDescriptor>;
    beforeEach(() => {
      table['keyed-fake'] = KEYED_FAKE_GEO;
    });
    afterEach(() => {
      delete table['keyed-fake'];
    });

    const addKeyed = (credentials: object, baseUrl = base()) =>
      ctx.authed('POST', '/api/v1/providers', {
        domain: 'geo',
        providerType: 'keyed-fake',
        displayName: 'Keyed',
        credentials,
        config: { baseUrl },
      });

    const idOf = async (res: Response) => {
      const text = await res.clone().text();
      expect(res.status, text).toBe(201);
      return (JSON.parse(text) as DataEnvelope<{ id: string }>).data.id;
    };

    test('cannot be added without its key', async () => {
      expect((await addKeyed({})).status).toBe(400);
    });

    test('sends the stored key to the vendor, and never returns or logs it', async () => {
      await settings({ locationEnabled: true });
      const levels = ['error', 'warn', 'info', 'debug'] as const;
      const spies = levels.map((level) => spyOn(logger, level));
      try {
        const created = await addKeyed({ apiKey: KEY });
        const id = await idOf(created);
        const replies = [
          await created.text(),
          JSON.stringify(await reverse()),
          await (await ctx.authed('POST', `/api/v1/providers/${id}/test`)).text(),
        ];
        expect(seen[0]?.searchParams.get(KEYED_GEO_QUERY_PARAM)).toBe(KEY);
        const failing = await addKeyed({ apiKey: KEY }, base('/fail'));
        const failingId = await idOf(failing);
        replies.push(
          await failing.text(),
          await (await ctx.authed('GET', '/api/v1/providers')).text()
        );
        await settings({ providerDefaults: { geo: failingId } });
        const failed = await ctx.authed('POST', '/api/v1/location/reverse', HERE);
        expect(failed.status).toBe(502);
        replies.push(await failed.text());
        for (const reply of replies) expect(reply).not.toContain(KEY);
        expect(JSON.stringify(spies.map((spy) => spy.mock.calls))).not.toContain(KEY);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });

    test('a base URL change without the key again is refused, and keeps the old key', async () => {
      await settings({ locationEnabled: true });
      const id = await idOf(await addKeyed({ apiKey: KEY }));
      const moved = await ctx.authed('PUT', `/api/v1/providers/${id}`, {
        config: { baseUrl: base('/elsewhere') },
      });
      expect(moved.status).toBe(400);
      expect(await moved.text()).not.toContain(KEY);
      await reverse();
      expect(seen.at(-1)?.pathname).toBe('/reverse');
      expect(seen.at(-1)?.searchParams.get(KEYED_GEO_QUERY_PARAM)).toBe(KEY);

      const reentered = await ctx.authed('PUT', `/api/v1/providers/${id}`, {
        config: { baseUrl: base('/elsewhere') },
        credentials: { apiKey: 'a-new-key' },
      });
      expect(reentered.status, await reentered.clone().text()).toBe(200);
      await reverse();
      expect(seen.at(-1)?.pathname).toBe('/elsewhere/reverse');
      expect(seen.at(-1)?.searchParams.get(KEYED_GEO_QUERY_PARAM)).toBe('a-new-key');
    });

    test('a stored key that cannot be read is a 502 with the usual message, logged by type and class only', async () => {
      await settings({ locationEnabled: true });
      const id = await idOf(await addKeyed({ apiKey: KEY }));
      await ctx.sql.run("UPDATE user_providers SET credentials = 'garbage' WHERE id = ?", [id]);
      const warn = spyOn(logger, 'warn');
      try {
        const res = await ctx.authed('POST', '/api/v1/location/reverse', HERE);
        expect(res.status).toBe(502);
        expect(await res.text()).toContain("Couldn't reach the place finder");
        expect(seen).toHaveLength(0);
        const setup = warn.mock.calls.filter(
          ([message]) => message === 'Place finder setup failed'
        );
        expect(setup).toHaveLength(1);
        const context = setup[0]?.[1] as Record<string, unknown>;
        expect(Object.keys(context).sort()).toEqual(['errorClass', 'providerType']);
        expect(context.providerType).toBe('keyed-fake');
        expect(typeof context.errorClass).toBe('string');
        expect(JSON.stringify(warn.mock.calls)).not.toContain(KEY);
        expect(JSON.stringify(warn.mock.calls)).not.toContain('garbage');
      } finally {
        warn.mockRestore();
      }
    });

    test('keyless place finders still send no key', async () => {
      await settings({ locationEnabled: true });
      await addPhoton(base());
      await reverse();
      expect(seen[0]?.searchParams.has(KEYED_GEO_QUERY_PARAM)).toBe(false);
    });
  });

  test('a setup error meant for the user keeps its status and message, unlogged as a setup failure', async () => {
    await settings({ locationEnabled: true });
    const { id } = await addPhoton(base());
    await ctx.sql.run("UPDATE user_providers SET provider_type = 'retired' WHERE id = ?", [id]);
    const warn = spyOn(logger, 'warn');
    try {
      const res = await ctx.authed('POST', '/api/v1/location/reverse', HERE);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('Unsupported geocoder type');
      expect(seen).toHaveLength(0);
      expect(warn.mock.calls.some(([message]) => message === 'Place finder setup failed')).toBe(
        false
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('a failed lookup is not logged as a setup failure', async () => {
    await settings({ locationEnabled: true });
    await addPhoton(base('/fail'));
    const warn = spyOn(logger, 'warn');
    try {
      expect((await ctx.authed('POST', '/api/v1/location/reverse', HERE)).status).toBe(502);
      expect(warn.mock.calls.some(([message]) => message === 'Place finder setup failed')).toBe(
        false
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('rejects unknown fields and bad language tags', async () => {
    for (const body of [
      { ...HERE, extra: 1 },
      { ...HERE, lang: 'en;q=1' },
      { ...HERE, prefer: 'coffee' },
    ]) {
      expect((await ctx.authed('POST', '/api/v1/location/reverse', body)).status).toBe(400);
    }
  });
});
