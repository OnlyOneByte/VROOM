import type { PrivateEndpointPolicy } from '../../../../utils/outbound-url';

export type GeoKind = 'fuel_station' | 'charger' | 'place' | 'address';

export interface GeoCandidate {
  label: string;
  kind: GeoKind;
  address: string;
  distanceM: number;
}

export interface ReverseQuery {
  latE6: number;
  lngE6: number;
  lang: string;
  limit: number;
}

export interface GeoProvider {
  reverse(query: ReverseQuery): Promise<GeoCandidate[]>;
}

export interface GeoProviderSettings {
  baseUrl: string;
  outbound: PrivateEndpointPolicy;
  apiKey?: string;
}

export interface GeoFeatures {
  attribution: string;
  minIntervalMs: number;
}
