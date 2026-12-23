import { z } from 'zod';
import type { UserProvider } from '../../../../db/schema';
import { ValidationError } from '../../../../errors';
import { decrypt, secretContextOf } from '../../../../utils/encryption';
import { ALLOW_PRIVATE, assertSafeOutboundUrl } from '../../../../utils/outbound-url';
import { alwaysAvailable, type ProviderDescriptor } from '../../descriptor';
import { type InstantiationSpec, instantiateProvider, lookupDescriptor } from '../../instantiate';
import type { GeoFeatures, GeoProvider, GeoProviderSettings } from './geo-provider';
import { NominatimGeoProvider } from './nominatim';
import { PhotonGeoProvider } from './photon';

export type GeoProviderDescriptor = ProviderDescriptor<
  'geo',
  GeoProviderSettings,
  GeoProvider,
  GeoFeatures
>;

const BASE_URL_LABEL = 'Geocoder base URL';
const OSM_ATTRIBUTION = 'Data © OpenStreetMap contributors';

const geoConfigSchema = z
  .strictObject({
    baseUrl: z
      .string({ message: 'A geocoder needs a base URL' })
      .min(1, 'A geocoder needs a base URL'),
  })
  .superRefine((config, ctx) => {
    try {
      assertSafeOutboundUrl(config.baseUrl, BASE_URL_LABEL, ALLOW_PRIVATE);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: (error as Error).message, path: ['baseUrl'] });
    }
  });

export interface GeoVendorSpec {
  label: string;
  shortLabel: string;
  description: string;
  baseUrl: string;
  help: string;
  features: GeoFeatures;
  apiKey?: true | 'optional';
  adapter: new (settings: GeoProviderSettings, minIntervalMs: number) => GeoProvider;
}

export function geoDescriptor(spec: GeoVendorSpec): GeoProviderDescriptor {
  return {
    capability: 'geo',
    label: spec.label,
    shortLabel: spec.shortLabel,
    description: spec.description,
    scope: 'user',
    availability: alwaysAvailable,
    config: {
      schema: geoConfigSchema,
      fields: [
        {
          key: 'baseUrl',
          label: 'Base URL',
          kind: 'url',
          required: true,
          default: spec.baseUrl,
          help: spec.help,
        },
      ],
    },
    secrets: spec.apiKey
      ? [
          {
            key: 'apiKey',
            label: 'API key',
            required: spec.apiKey === true,
            reenterWhenChanged: ['baseUrl'],
          },
        ]
      : [],
    connect: 'form',
    features: spec.features,
    create: (settings) => {
      if (!settings.baseUrl) throw new ValidationError(`${spec.shortLabel} needs a base URL`);
      return new spec.adapter(settings, spec.features.minIntervalMs);
    },
  };
}

export const GEO_PROVIDERS = {
  nominatim: geoDescriptor({
    label: 'Nominatim (OpenStreetMap)',
    shortLabel: 'Nominatim',
    description: 'Place names from OpenStreetMap. Use the public server or run your own.',
    baseUrl: 'https://nominatim.openstreetmap.org',
    help: 'The public server allows about one lookup a second. Your own server has no limit.',
    features: { attribution: OSM_ATTRIBUTION, minIntervalMs: 1_000 },
    adapter: NominatimGeoProvider,
  }),
  photon: geoDescriptor({
    label: 'Photon (self-hostable)',
    shortLabel: 'Photon',
    description:
      'Place names from OpenStreetMap through Photon. Use the public server or run your own.',
    baseUrl: 'https://photon.komoot.io',
    help: 'The public server is shared fairly by everyone. For heavy use, run your own.',
    features: { attribution: OSM_ATTRIBUTION, minIntervalMs: 0 },
    adapter: PhotonGeoProvider,
  }),
} satisfies Record<string, GeoProviderDescriptor>;

const GEO_INSTANTIATION: InstantiationSpec<'geo', GeoProviderSettings, GeoProvider, GeoFeatures> = {
  descriptorOf: (row) => lookupDescriptor<GeoProviderDescriptor>(GEO_PROVIDERS, row.providerType),
  unsupported: (providerType) => `Unsupported geocoder type: ${providerType}`,
  input: async (row, descriptor, outboundPolicy) => {
    const baseUrl = (row.config as Record<string, unknown> | null)?.baseUrl as string;
    const outbound = await outboundPolicy();
    if (typeof baseUrl === 'string') assertSafeOutboundUrl(baseUrl, BASE_URL_LABEL, outbound);
    const apiKey = descriptor.secrets.length > 0 ? storedApiKey(row) : undefined;
    return { baseUrl, outbound, ...(apiKey && { apiKey }) };
  },
};

export async function getGeoProvider(
  row: UserProvider
): Promise<{ provider: GeoProvider; attribution: string }> {
  const { descriptor, instance } = await instantiateProvider(GEO_INSTANTIATION, row);
  return { provider: instance, attribution: descriptor.features.attribution };
}

function storedApiKey(row: UserProvider): string | undefined {
  const credentials = JSON.parse(decrypt(row.credentials, secretContextOf(row))) as Record<
    string,
    unknown
  >;
  return typeof credentials.apiKey === 'string' && credentials.apiKey !== ''
    ? credentials.apiKey
    : undefined;
}
