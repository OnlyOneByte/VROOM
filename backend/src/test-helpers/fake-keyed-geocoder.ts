import type {
  GeoCandidate,
  GeoProvider,
  GeoProviderSettings,
  ReverseQuery,
} from '../api/providers/domains/geo/geo-provider';
import {
  degrees,
  distanceMetres,
  getGeoJson,
  trimGeoBaseUrl,
} from '../api/providers/domains/geo/geo-transport';
import { type GeoProviderDescriptor, geoDescriptor } from '../api/providers/domains/geo/registry';

interface KeyedFeature {
  geometry?: { coordinates?: unknown };
  properties?: { name?: unknown };
}

export const KEYED_GEO_QUERY_PARAM = 'key';

export class KeyedFakeGeoProvider implements GeoProvider {
  constructor(
    private readonly settings: GeoProviderSettings,
    private readonly minIntervalMs: number
  ) {}

  async reverse(query: ReverseQuery): Promise<GeoCandidate[]> {
    const params = new URLSearchParams({
      lat: degrees(query.latE6),
      lon: degrees(query.lngE6),
      limit: String(query.limit),
    });
    if (this.settings.apiKey) params.set(KEYED_GEO_QUERY_PARAM, this.settings.apiKey);
    const body = await getGeoJson<{ features?: unknown }>({
      providerType: 'keyed-fake',
      url: `${trimGeoBaseUrl(this.settings.baseUrl)}/reverse?${params}`,
      lang: query.lang,
      minIntervalMs: this.minIntervalMs,
      outbound: this.settings.outbound,
    });
    const features = Array.isArray(body?.features) ? (body.features as KeyedFeature[]) : [];
    return features.flatMap((feature) => {
      const [lng, lat] = Array.isArray(feature.geometry?.coordinates)
        ? feature.geometry.coordinates.map(Number)
        : [];
      const name = feature.properties?.name;
      if (typeof name !== 'string' || name === '' || !Number.isFinite(lat) || !Number.isFinite(lng))
        return [];
      return [
        {
          label: name,
          kind: 'place' as const,
          address: '',
          distanceM: distanceMetres(query.latE6, query.lngE6, lat as number, lng as number),
        },
      ];
    });
  }
}

export const KEYED_FAKE_GEO: GeoProviderDescriptor = geoDescriptor({
  label: 'Keyed test geocoder',
  shortLabel: 'Keyed test',
  description: 'A geocoder that needs an API key. Used only in tests.',
  baseUrl: 'https://geo.example.com',
  help: 'Used only in tests.',
  features: { attribution: 'Test data', minIntervalMs: 0 },
  apiKey: true,
  adapter: KeyedFakeGeoProvider,
});
