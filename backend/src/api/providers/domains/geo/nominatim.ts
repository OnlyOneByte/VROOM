import type {
  GeoCandidate,
  GeoKind,
  GeoProvider,
  GeoProviderSettings,
  ReverseQuery,
} from './geo-provider';
import { degrees, distanceMetres, getGeoJson, trimGeoBaseUrl } from './geo-transport';

interface NominatimPlace {
  error?: unknown;
  lat?: unknown;
  lon?: unknown;
  category?: unknown;
  type?: unknown;
  name?: unknown;
  display_name?: unknown;
  address?: Record<string, unknown>;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export function osmKind(key: string, value: string, named: boolean): GeoKind {
  if (key === 'amenity' && value === 'fuel') return 'fuel_station';
  if (key === 'amenity' && value === 'charging_station') return 'charger';
  return named ? 'place' : 'address';
}

function street(address: Record<string, unknown> | undefined): string {
  return [text(address?.road), text(address?.house_number)].filter(Boolean).join(' ');
}

export class NominatimGeoProvider implements GeoProvider {
  constructor(
    private readonly settings: GeoProviderSettings,
    private readonly minIntervalMs: number
  ) {}

  async reverse(query: ReverseQuery): Promise<GeoCandidate[]> {
    const params = new URLSearchParams({
      format: 'jsonv2',
      lat: degrees(query.latE6),
      lon: degrees(query.lngE6),
      zoom: '18',
      addressdetails: '1',
      'accept-language': query.lang,
    });
    const place = await getGeoJson<NominatimPlace>({
      providerType: 'nominatim',
      url: `${trimGeoBaseUrl(this.settings.baseUrl)}/reverse?${params}`,
      lang: query.lang,
      minIntervalMs: this.minIntervalMs,
      outbound: this.settings.outbound,
    });
    if (!place || place.error !== undefined) return [];
    const lat = Number(place.lat);
    const lng = Number(place.lon);
    const name = text(place.name);
    const address = text(place.display_name);
    const label = name || street(place.address) || address.split(',')[0]?.trim() || '';
    if (!label || !Number.isFinite(lat) || !Number.isFinite(lng)) return [];
    return [
      {
        label,
        kind: osmKind(text(place.category), text(place.type), name !== ''),
        address,
        distanceM: distanceMetres(query.latE6, query.lngE6, lat, lng),
      },
    ].slice(0, query.limit);
  }
}
