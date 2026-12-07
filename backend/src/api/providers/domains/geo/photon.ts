import type { GeoCandidate, GeoProvider, GeoProviderSettings, ReverseQuery } from './geo-provider';
import { degrees, distanceMetres, getGeoJson, trimGeoBaseUrl } from './geo-transport';
import { osmKind } from './nominatim';

interface PhotonFeature {
  geometry?: { coordinates?: unknown };
  properties?: Record<string, unknown>;
}

const PHOTON_LANGUAGES = new Set(['en', 'de', 'fr', 'it']);

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function candidate(feature: PhotonFeature, query: ReverseQuery): GeoCandidate | null {
  const props = feature.properties ?? {};
  const coordinates = feature.geometry?.coordinates;
  if (!Array.isArray(coordinates)) return null;
  const lng = Number(coordinates[0]);
  const lat = Number(coordinates[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const name = text(props.name);
  const street = [text(props.street), text(props.housenumber)].filter(Boolean).join(' ');
  const town = [text(props.postcode), text(props.city)].filter(Boolean).join(' ');
  const label = name || street;
  if (!label) return null;
  return {
    label,
    kind: osmKind(text(props.osm_key), text(props.osm_value), name !== ''),
    address: [name && street, town, text(props.country)].filter(Boolean).join(', '),
    distanceM: distanceMetres(query.latE6, query.lngE6, lat, lng),
  };
}

export class PhotonGeoProvider implements GeoProvider {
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
    const lang = query.lang.slice(0, 2).toLowerCase();
    if (PHOTON_LANGUAGES.has(lang)) params.set('lang', lang);
    const body = await getGeoJson<{ features?: unknown }>({
      providerType: 'photon',
      url: `${trimGeoBaseUrl(this.settings.baseUrl)}/reverse?${params}`,
      lang: query.lang,
      minIntervalMs: this.minIntervalMs,
      outbound: this.settings.outbound,
    });
    const features = Array.isArray(body?.features) ? (body.features as PhotonFeature[]) : [];
    return features
      .map((feature) => candidate(feature, query))
      .filter((found): found is GeoCandidate => found !== null)
      .slice(0, query.limit);
  }
}
